// Real-Time Media Deepfakes — pure helpers shared by the page hook
// (client/dom/media.ts, which owns the Insertable Streams pipelines, canvas
// and WASM stages) and the demo app settings (which owns the preset list).
//
// Everything in this module is a pure function over raw RGBA / PCM buffers,
// so it runs both in the proxied page realm and in plain Node tests: no
// canvas, no MediaStream, no I/O. Realm-specific machinery intentionally
// lives on the caller side.

/**
 * GPU-free pixel transforms applied per-frame to a captured video track.
 *
 * - "off" / "passthrough": no-op in the pure layer (the hook still routes
 *   the track through a pipeline so a preset can be switched at runtime).
 * - "pixelate": implemented canvas-side (downscale/upscale); validated here,
 *   never applied to raw pixels.
 */
export type MediaFilterPreset =
	| "off"
	| "passthrough"
	| "grayscale"
	| "sepia"
	| "invert"
	| "blur"
	| "pixelate";

export const MEDIA_FILTER_CHANNEL = "$scramjet$media$filter";

export const MEDIA_FILTER_PRESETS: ReadonlyArray<{
	value: MediaFilterPreset;
	label: string;
}> = [
	{ value: "off", label: "Off (no interception)" },
	{ value: "grayscale", label: "Grayscale" },
	{ value: "sepia", label: "Sepia" },
	{ value: "invert", label: "Invert" },
	{ value: "blur", label: "Blur" },
	{ value: "pixelate", label: "Pixelate" },
];

export function isMediaFilterPreset(value: unknown): value is MediaFilterPreset {
	return (
		typeof value === "string" &&
		MEDIA_FILTER_PRESETS.some((p) => p.value === value)
	);
}

function clampByte(value: number): number {
	return value < 0 ? 0 : value > 255 ? 255 : value;
}

/**
 * Apply a per-pixel RGBA transform in place. `data` is the raw buffer from
 * `ImageData.data` (4 bytes per pixel). `width`/`height` are only consulted
 * by "blur" and ignored by the stateless per-pixel presets. Pixel-presets
 * beyond the per-pixel ones ("off", "passthrough", "pixelate", "blur"
 * without dimensions) are no-ops here.
 */
export function applyPixelPreset(
	data: Uint8ClampedArray,
	preset: MediaFilterPreset,
	width = 0,
	height = 0
): void {
	switch (preset) {
		case "grayscale": {
			// Rec. 601 luma — perceptual brightness keeps contrast intact.
			for (let i = 0; i < data.length; i += 4) {
				const v =
					0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
				data[i] = v;
				data[i + 1] = v;
				data[i + 2] = v;
			}
			return;
		}
		case "sepia": {
			for (let i = 0; i < data.length; i += 4) {
				const r = data[i];
				const g = data[i + 1];
				const b = data[i + 2];
				data[i] = clampByte(0.393 * r + 0.769 * g + 0.189 * b);
				data[i + 1] = clampByte(0.349 * r + 0.686 * g + 0.168 * b);
				data[i + 2] = clampByte(0.272 * r + 0.534 * g + 0.131 * b);
			}
			return;
		}
		case "invert": {
			for (let i = 0; i < data.length; i += 4) {
				data[i] = 255 - data[i];
				data[i + 1] = 255 - data[i + 1];
				data[i + 2] = 255 - data[i + 2];
			}
			return;
		}
		case "blur": {
			if (width > 0 && height > 0) {
				applyPixelBlur(data, width, height);
			}
			return;
		}
		default:
			// off / passthrough / pixelate — nothing to do on raw pixels.
			return;
	}
}

/**
 * 3x3 box blur. Edge pixels are copied straight through (simpler than
 * clamping a trailing kernel, and plenty for a live video feed).
 * `data.length` must equal `width * height * 4` with RGBA ordering.
 */
export function applyPixelBlur(
	data: Uint8ClampedArray,
	width: number,
	height: number
): void {
	const out = new Uint8ClampedArray(data.length);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const offset = (y * width + x) * 4;
			let r = 0;
			let g = 0;
			let b = 0;
			let n = 0;
			for (let dy = -1; dy <= 1; dy++) {
				const ny = y + dy;
				if (ny < 0 || ny >= height) continue;
				for (let dx = -1; dx <= 1; dx++) {
					const nx = x + dx;
					if (nx < 0 || nx >= width) continue;
					const o = (ny * width + nx) * 4;
					r += data[o];
					g += data[o + 1];
					b += data[o + 2];
					n++;
				}
			}
			out[offset] = n ? r / n : data[offset];
			out[offset + 1] = n ? g / n : data[offset + 1];
			out[offset + 2] = n ? b / n : data[offset + 2];
			out[offset + 3] = data[offset + 3];
		}
	}
	data.set(out);
}

/**
 * In-place PCM gain scaling for float32 audio planes (the format produced by
 * MediaStreamTrackProcessor audio chunks under "f32-planar"). Samples are
 * clamped to [-1, 1] so the gain can't clip-inject NaNs downstream. This is
 * the demonstration DSP primitive; heavier effects (pitch/formant/reverb)
 * plug into the same slot with real codecs or WASM.
 */
export function scaleAudioSamples(
	samples: Float32Array,
	factor: number
): void {
	if (factor === 1) return;
	for (let i = 0; i < samples.length; i++) {
		const v = samples[i] * factor;
		samples[i] = v > 1 ? 1 : v < -1 ? -1 : v;
	}
}