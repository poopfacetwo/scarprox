import { ScramjetClient } from "@client/index";
import { hashString, mulberry32 } from "@client/helpers";

// WebCodecs fingerprinting: the codec-support matrix and the media-capability
// answers (smooth / powerEfficiency / hardwareAcceleration) are strongly
// correlated with the installed GPU, its drivers, and hardware-acceleration
// policy. Detectors hash:
//
//   - `VideoEncoder.isConfigSupported(...)` / `VideoDecoder...` /
//     `AudioEncoder...` / `AudioDecoder...` support matrices,
//   - `navigator.mediaCapabilities.decodingInfo()/encodingInfo()`
//     hardware-acceleration probes.
//
// When `spoofCodecs` is enabled, both surfaces get deterministic per-session
// noise: each codec/signature hashes into a stable "tweak" so the same probe
// always returns the same answer within a session (stable fingerprint) but
// the matrix as a whole no longer matches the real device.
//
// We never flip `supported` for mainstream codecs (that would break real
// playback); noise only affects rare-codec support and the
// power-efficiency hints, which no page depends on for correctness.

export function enabled(client: ScramjetClient): boolean {
	return client.flagEnabled("spoofCodecs");
}

const seedFor = (sessionSeed: number, salt: string) =>
	hashString(salt + "|" + sessionSeed.toString(36));

// Codecs that must never be flipped to "unsupported" — flipping these would
// break legitimate video/audio playback, not just fingerprinting probes.
const SAFE_CODECS = new Set([
	"avc1",
	"avc3",
	"hev1",
	"hvc1",
	"vp8",
	"vp09",
	"av01",
	"opus",
	"mp4a",
	"flac",
	"vorbis",
	"mp3",
	"pcm",
	"ulaw",
	"alaw",
	"speex",
]);

function codecFamily(codec: string): string {
	const m = /^([a-z0-9]{4,5})/.exec(codec || "");
	return m ? m[1].toLowerCase() : "";
}

export default function (client: ScramjetClient) {
	const sessionSeed = hashString(
		String(client.config.fingerprintSeed ?? "") + "|codecs"
	);

	// Wrap the four static isConfigSupported probes. Deterministic per
	// (session, codec) — rare codecs have a ~25% chance of being reported
	// unsupported; mainstream codecs always keep their real answer.
	const wrapIsConfigSupported = (ctx: { args: any[]; call(): any }) => {
		const result = ctx.call();
		if (!result || typeof result.then !== "function") return result;
		return result.then((res: any) => {
			if (!res || typeof res !== "object") return res;
			const config = ctx.args[0];
			const codec =
				config && typeof config === "object"
					? String((config as { codec?: string }).codec ?? "")
					: "";
			const family = codecFamily(codec);
			if (!family || SAFE_CODECS.has(family)) return res;
			const rng = mulberry32(seedFor(sessionSeed, family));
			if (res.supported === true && rng() < 0.25) {
				return { ...res, supported: false };
			}
			return res;
		});
	};

	client.Proxy("VideoEncoder.isConfigSupported", {
		apply(ctx) {
			return wrapIsConfigSupported(ctx);
		},
	});
	client.Proxy("AudioEncoder.isConfigSupported", {
		apply(ctx) {
			return wrapIsConfigSupported(ctx);
		},
	});
	client.Proxy("VideoDecoder.isConfigSupported", {
		apply(ctx) {
			return wrapIsConfigSupported(ctx);
		},
	});
	client.Proxy("AudioDecoder.isConfigSupported", {
		apply(ctx) {
			return wrapIsConfigSupported(ctx);
		},
	});

	// MediaCapabilities hardware-acceleration probes. We never touch
	// `supported` or `smooth` (pages use them to pick streams); we only nudge
	// the power-efficiency hint down one notch for a deterministic subset of
	// signatures, which keeps the probe noisy without breaking playback.
	const wrapCapabilities = (ctx: { args: any[]; call(): any }) => {
		const result = ctx.call();
		if (!result || typeof result.then !== "function") return result;
		return result.then((res: any) => {
			if (!res || typeof res !== "object") return res;
			const signature =
				String(ctx.args[0]?.codec ?? "") +
				"|" +
				String(ctx.args[0]?.video?.hardwareAcceleration ?? "no-preference");
			const rng = mulberry32(seedFor(sessionSeed, signature));
			if (res.supported !== true || rng() >= 0.4) return res;
			const efficiency = String(res.powerEfficiency ?? "");
			let next = efficiency;
			if (efficiency === "high-powersaving") next = "medium-powersaving";
			else if (efficiency === "medium-powersaving") next = "low-powersaving";
			if (next !== efficiency) {
				return { ...res, powerEfficiency: next };
			}
			return res;
		});
	};

	client.Proxy("MediaCapabilities.prototype.decodingInfo", {
		apply(ctx) {
			return wrapCapabilities(ctx);
		},
	});
	client.Proxy("MediaCapabilities.prototype.encodingInfo", {
		apply(ctx) {
			return wrapCapabilities(ctx);
		},
	});
}
