import { ScramjetClient } from "@client/index";

// Anti-detection / fingerprint randomization.
//
// When `spoofFingerprint` is enabled we randomize the classic browser
// fingerprinting surfaces so a proxied site can't correlate the visitor's
// real device:
//
//   - canvas: `getImageData` pixels get deterministic per-session noise and
//     `toDataURL` output gets a per-session suffix, so hash-based canvas
//     fingerprints never match the real device (and differ across sessions).
//   - WebGL: vendor/renderer parameters are replaced with plausible generic
//     strings; `readPixels` buffers get the same noise treatment as canvas.
//   - audio: `sampleRate` is nudged by a tiny per-session offset.
//   - timezone: `getTimezoneOffset` is shifted to a fixed per-session target
//     zone, and `Intl.DateTimeFormat.resolvedOptions().timeZone` reports the
//     matching zone name so the two signals stay consistent with each other.
//   - screen: sizes outside the common set are reported as 1920x1080.
//
// All noise is seeded per session (frame id + page url) so it is stable
// within a session but different across sessions and across devices.

function hashString(str: string): number {
	let h = 5381;
	for (let i = 0; i < str.length; i++) {
		h = ((h << 5) + h + str.charCodeAt(i)) | 0;
	}
	return h >>> 0;
}

/** mulberry32: tiny deterministic PRNG, good enough for noise. */
function mulberry32(seed: number): () => number {
	let s = seed;
	return function () {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Sample a few bytes of a pixel buffer to derive a content-stable seed. */
function sampleHash(bytes: ArrayLike<number>): number {
	const n = Math.min(bytes.length, 4096);
	const step = Math.max(1, Math.floor(n / 256));
	let h = 0;
	for (let i = 0; i < n; i += step) {
		h = ((h << 5) + h + bytes[i]) | 0;
	}
	return h >>> 0;
}

function addPixelNoise(
	data: Uint8Array | Uint8ClampedArray,
	rng: () => number
) {
	// RGBA, one color channel at a time. Alpha is left alone so transparent
	// canvases stay transparent; the noise moves in full-integer steps so it
	// survives JPEG recompression the same way real content would.
	for (let i = 0; i < data.length; i += 4) {
		if (rng() < 0.2) {
			data[i] = (data[i] + (rng() < 0.5 ? 1 : 255)) & 255;
		}
	}
}

const COMMON_SCREEN_WIDTHS = new Set([
	1024, 1280, 1366, 1440, 1536, 1600, 1680, 1920, 2048, 2560, 2880, 3072,
	3840,
]);
const COMMON_SCREEN_HEIGHTS = new Set([
	600, 640, 720, 768, 800, 864, 900, 960, 1024, 1080, 1152, 1200, 1440,
	1536, 1600, 1620, 1800, 2160,
]);

const TARGET_TIMEZONES = [
	"Europe/Berlin",
	"America/New_York",
	"Asia/Tokyo",
	"Australia/Sydney",
	"Europe/London",
	"America/Los_Angeles",
	"Asia/Dubai",
	"Europe/Moscow",
];

const SPOOFED_WEBGL_STRINGS = [
	"ANGLE (Generic, NVIDIA GeForce GTX 1080 Direct3D11 vs_5_0 ps_5_0)",
	"ANGLE (Generic, AMD Radeon RX 570 Direct3D11 vs_5_0 ps_5_0)",
	"ANGLE (Generic, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0)",
	"WebKit WebGL",
	"Mesa/X.org llvmpipe (LLVM 15.0.4, 256 bits)",
];

const UNMASKED_VENDOR_WEBGL = 0x9245;
const UNMASKED_RENDERER_WEBGL = 0x9246;
const GL_VENDOR = 0x1f00;
const GL_RENDERER = 0x1f01;

/** Current offset in minutes of an IANA zone, or NaN on failure. */
function zoneOffsetMinutes(zone: string, refDate: Date): number {
	try {
		const formatter = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			timeZoneName: "longOffset",
		});
		const parts = formatter.formatToParts(refDate);
		const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
		const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name);
		if (!m) return NaN;
		const sign = m[1] === "-" ? -1 : 1;
		return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3] ?? "0", 10));
	} catch {
		return NaN;
	}
}

export function enabled(client: ScramjetClient): boolean {
	return client.flagEnabled("spoofFingerprint");
}

export default function (client: ScramjetClient) {
	const frameName = client.descriptors.get("window.name", client.global);
	const sessionSeed = hashString(
		String(frameName || "") + "|" + client.url.href
	);
	const sessionRng = mulberry32(sessionSeed);

	// --- canvas -----------------------------------------------------------

	const canvasRng = mulberry32(sessionSeed ^ 0x9e3779b9);

	client.Proxy("CanvasRenderingContext2D.prototype.getImageData", {
		apply(ctx) {
			const imageData = ctx.call();
			if (imageData && imageData.data && imageData.data.length > 0) {
				const rng = mulberry32(
					sessionSeed ^ 0x9e3779b9 ^ sampleHash(imageData.data)
				);
				addPixelNoise(imageData.data, rng);
			}
			return imageData;
		},
	});

	client.Proxy("HTMLCanvasElement.prototype.toDataURL", {
		apply(ctx) {
			const dataUrl = ctx.call();
			if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/")) {
				// The fragment is ignored by image decoders, so the result stays
				// a perfectly loadable data URL while no longer matching the
				// real device's exact canvas fingerprint.
				return dataUrl + "#" + sessionSeed.toString(36);
			}
			return dataUrl;
		},
	});

	// --- webgl ------------------------------------------------------------

	client.Proxy("WebGLRenderingContext.prototype.getParameter", {
		apply(ctx) {
			const pname = ctx.args[0];
			if (pname === UNMASKED_VENDOR_WEBGL || pname === GL_VENDOR) {
				return "WebKit";
			}
			if (pname === UNMASKED_RENDERER_WEBGL || pname === GL_RENDERER) {
				return SPOOFED_WEBGL_STRINGS[
					Math.floor(sessionRng() * SPOOFED_WEBGL_STRINGS.length)
				];
			}
			return ctx.call();
		},
	});

	client.Proxy("WebGLRenderingContext.prototype.readPixels", {
		apply(ctx) {
			ctx.call();
			const pixels = ctx.args[6];
			if (pixels && pixels.byteLength > 0) {
				const view = new Uint8Array(
					pixels.buffer,
					pixels.byteOffset,
					pixels.byteLength
				);
				const rng = mulberry32(
					sessionSeed ^ 0x85ebca6b ^ sampleHash(view)
				);
				addPixelNoise(view, rng);
			}
			return pixels;
		},
	});

	// --- audio ------------------------------------------------------------

	const audioSampleRateOffset = (sessionRng() - 0.5) * 4; // [-2, 2) Hz

	client.Trap("BaseAudioContext.prototype.sampleRate", {
		get(ctx) {
			const real = ctx.get();
			return typeof real === "number" ? real + audioSampleRateOffset : real;
		},
	});

	// --- timezone ---------------------------------------------------------

	const targetZone =
		TARGET_TIMEZONES[Math.floor(sessionRng() * TARGET_TIMEZONES.length)];
	const realOffsetMinutes = client.natives.call(
		"Date.prototype.getTimezoneOffset",
		new Date()
	);
	const targetOffsetMinutes = zoneOffsetMinutes(targetZone, new Date());
	const tzDeltaMinutes = Number.isFinite(targetOffsetMinutes)
		? targetOffsetMinutes - realOffsetMinutes
		: 0;

	client.Proxy("Date.prototype.getTimezoneOffset", {
		apply(ctx) {
			const real = ctx.call();
			return typeof real === "number" ? real + tzDeltaMinutes : real;
		},
	});

	client.Proxy("Intl.DateTimeFormat.prototype.resolvedOptions", {
		apply(ctx) {
			const options = ctx.call();
			if (options && typeof options === "object") {
				options.timeZone = targetZone;
			}
			return options;
		},
	});

	// --- screen -----------------------------------------------------------

	let spoofedWidth = 0;
	let spoofedHeight = 0;
	try {
		const realWidth = client.global.screen.width;
		const realHeight = client.global.screen.height;
		if (
			!COMMON_SCREEN_WIDTHS.has(realWidth) ||
			!COMMON_SCREEN_HEIGHTS.has(realHeight)
		) {
			spoofedWidth = 1920;
			spoofedHeight = 1080;
		}
	} catch {
		// screen access failed entirely; fall through to real values
	}

	const spoofScreenValue = (real: number): number =>
		spoofedWidth === 0 ? real : spoofedWidth;

	client.Trap("screen.width", {
		get(ctx) {
			return spoofScreenValue(ctx.get());
		},
	});
	client.Trap("screen.height", {
		get(ctx) {
			return spoofedWidth === 0 ? ctx.get() : spoofedHeight;
		},
	});
	client.Trap("screen.availWidth", {
		get(ctx) {
			return spoofScreenValue(ctx.get());
		},
	});
	client.Trap("screen.availHeight", {
		get(ctx) {
			return spoofedWidth === 0 ? ctx.get() : spoofedHeight;
		},
	});
}
