import { ScramjetClient } from "@client/index";
import {
	applyPixelPreset,
	isMediaFilterPreset,
	scaleAudioSamples,
	MEDIA_FILTER_CHANNEL,
	MediaFilterPreset,
} from "@/shared/media";

// Real-Time Media Deepfakes — page hook.
//
// When the `mediaDeepfake` flag is on, `navigator.mediaDevices.getUserMedia`
// (and `getDisplayMedia`) return streams whose every video/audio track has
// been routed through an Insertable Streams pipeline:
//
//   MediaStreamTrackProcessor -> transform -> MediaStreamTrackGenerator
//
// The generator track is what the site receives, so both
// RTCPeerConnection.addTrack() and <video>.srcObject get the processed feed
// while the site believes it is reading the hardware camera directly.
//
// The active transform is a runtime preset pushed by the embedding app over
// the `$scramjet$media$filter` channel — no preset means a zero-effect
// passthrough, so the pipeline can be (re)styled mid-session without the page
// re-requesting the camera. Heavy DSP/CV stages (WASM face-mesh, pitch
// shifting) are meant to slot into `transformVideoFrame` / `transformAudioData`
// and, for SIMD/threads, require the separate `mediaIsolation` mode.

type MediaState = {
	preset: MediaFilterPreset;
	/** Audio gain multiplier; 1 = identity. */
	audioGain: number;
};

let mediaState: MediaState = { preset: "off", audioGain: 1 };

export function enabled(client: ScramjetClient): boolean {
	return (
		client.flagEnabled("mediaDeepfake") &&
		typeof (globalThis as any).MediaStreamTrackProcessor === "function"
	);
}

export default function (client: ScramjetClient, self: typeof globalThis) {
	if ((self as any).$scramjet$mediaHooked) return;
	(self as any).$scramjet$mediaHooked = true;

	// Runtime filter control from the embedding app.
	self.addEventListener("message", (ev: MessageEvent) => {
		const data = (ev as any).data;
		if (!data || typeof data !== "object") return;
		const msg = data[MEDIA_FILTER_CHANNEL];
		if (!msg || typeof msg !== "object") return;
		if (isMediaFilterPreset(msg.preset)) mediaState.preset = msg.preset;
		if (
			typeof msg.audioGain === "number" &&
			Number.isFinite(msg.audioGain)
		) {
			mediaState.audioGain = msg.audioGain;
		}
	});

	const wrapStream = (promise: Promise<MediaStream>): Promise<MediaStream> =>
		promise.then(async (stream) => {
			try {
				const out = new MediaStream();
				for (const track of stream.getTracks()) {
					if (track.kind === "video") {
						out.addTrack(await videoTrackPipeline(track));
					} else if (track.kind === "audio") {
						out.addTrack(await audioTrackPipeline(track));
					} else {
						out.addTrack(track);
					}
				}
				return out;
			} catch (err) {
				// Interception must never break a site's camera path; fall back
				// to the original stream.
				return stream;
			}
		});

	client.Proxy("navigator.mediaDevices.getUserMedia", {
		apply(ctx) {
			const promise = ctx.call() as Promise<MediaStream>;
			if (promise && typeof (promise as any).then === "function") {
				ctx.return(wrapStream(promise));
			}
		},
	});
	client.Proxy("navigator.mediaDevices.getDisplayMedia", {
		apply(ctx) {
			const promise = ctx.call() as Promise<MediaStream>;
			if (promise && typeof (promise as any).then === "function") {
				ctx.return(wrapStream(promise));
			}
		},
	});
}

// ---------------------------------------------------------------------------
// video track pipeline
// ---------------------------------------------------------------------------

function videoTrackPipeline(
	track: MediaStreamTrack
): Promise<MediaStreamTrack> {
	const Processor = (globalThis as any).MediaStreamTrackProcessor;
	const Generator = (globalThis as any).MediaStreamTrackGenerator;
	if (typeof Processor !== "function" || typeof Generator !== "function") {
		return Promise.resolve(track);
	}
	const processor = new Processor({ track });
	const generator = new Generator({ kind: "video" });
	// eslint-disable-next-line @typescript-eslint/no-floating-promises
	runVideoPipeline(processor, generator, track);
	return Promise.resolve(generator);
}

async function runVideoPipeline(
	processor: any,
	generator: any,
	source: MediaStreamTrack
): Promise<void> {
	const reader = processor.readable.getReader();
	const writer = generator.writable.getWriter();
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			let out: VideoFrame = value;
			try {
				out = transformVideoFrame(value, mediaState.preset);
			} catch {
				// keep the untouched frame on any processing error
				out = value;
			}
			await writer.write(out);
		}
	} catch {
		// writer closed (site stopped the track) or source ended
	} finally {
		try {
			reader.cancel();
		} catch {}
		try {
			writer.close();
		} catch {}
		try {
			source.stop();
		} catch {}
	}
}

let filterCanvas: HTMLCanvasElement | null = null;
let filterCtx: CanvasRenderingContext2D | null = null;
let scratchCanvas: HTMLCanvasElement | null = null;

function transformVideoFrame(
	frame: VideoFrame,
	preset: MediaFilterPreset
): VideoFrame {
	if (preset === "off" || preset === "passthrough") return frame;
	const width = frame.displayWidth;
	const height = frame.displayHeight;
	if (!width || !height) return frame;

	const doc = (globalThis as unknown as Window).document;
	try {
		if (!filterCanvas) filterCanvas = doc.createElement("canvas");
		if (filterCanvas.width !== width) filterCanvas.width = width;
		if (filterCanvas.height !== height) filterCanvas.height = height;
		if (!filterCtx) {
			filterCtx = filterCanvas.getContext("2d", {
				willReadFrequently: true,
			});
		}
	} catch {
		return frame;
	}
	if (!filterCtx) return frame;

	const { canvas, ctx } = { canvas: filterCanvas, ctx: filterCtx };
	const timestamp = frame.timestamp;
	const duration = frame.duration ?? undefined;

	try {
		ctx.drawImage(frame, 0, 0, width, height);
	} catch {
		return frame;
	}

	if (preset === "pixelate") {
		// Downscale to a coarse grid on a scratch canvas, then upscale with
		// smoothing disabled → clean blocks.
		const sw = Math.max(4, Math.round(width / 24));
		const sh = Math.max(3, Math.round(height / 18));
		try {
			if (!scratchCanvas) scratchCanvas = doc.createElement("canvas");
			scratchCanvas.width = sw;
			scratchCanvas.height = sh;
			const sctx = scratchCanvas.getContext("2d");
			if (sctx) {
				sctx.imageSmoothingEnabled = true;
				sctx.drawImage(canvas, 0, 0, width, height, 0, 0, sw, sh);
				ctx.imageSmoothingEnabled = false;
				ctx.drawImage(scratchCanvas, 0, 0, sw, sh, 0, 0, width, height);
			}
		} catch {}
	}

	let image: ImageData;
	try {
		image = ctx.getImageData(0, 0, width, height);
		applyPixelPreset(image.data, preset, width, height);
		ctx.putImageData(image, 0, 0);
	} catch {
		return frame;
	}

	const VideoFrameCtor = (globalThis as any).VideoFrame;
	if (typeof VideoFrameCtor !== "function") return frame;
	const out = new VideoFrameCtor(canvas, {
		timestamp,
		duration,
		alpha: "discard",
	});
	frame.close();
	return out as VideoFrame;
}

// ---------------------------------------------------------------------------
// audio track pipeline
// ---------------------------------------------------------------------------

function audioTrackPipeline(
	track: MediaStreamTrack
): Promise<MediaStreamTrack> {
	const Processor = (globalThis as any).MediaStreamTrackProcessor;
	const Generator = (globalThis as any).MediaStreamTrackGenerator;
	if (typeof Processor !== "function" || typeof Generator !== "function") {
		return Promise.resolve(track);
	}
	const processor = new Processor({ track });
	const generator = new Generator({ kind: "audio" });
	// eslint-disable-next-line @typescript-eslint/no-floating-promises
	runAudioPipeline(processor, generator, track);
	return Promise.resolve(generator);
}

async function runAudioPipeline(
	processor: any,
	generator: any,
	source: MediaStreamTrack
): Promise<void> {
	const reader = processor.readable.getReader();
	const writer = generator.writable.getWriter();
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			let out: AudioData = value;
			try {
				out = transformAudioData(value, mediaState.audioGain);
			} catch {
				out = value;
			}
			await writer.write(out);
		}
	} catch {
		// writer closed or source ended
	} finally {
		try {
			reader.cancel();
		} catch {}
		try {
			writer.close();
		} catch {}
		try {
			source.stop();
		} catch {}
	}
}

/**
 * PCM gain on the audio pipeline. Only f32-planar chunks are touched (the
 * format MediaStreamTrackProcessor emits by default); anything else passes
 * through untouched. This is the DSP slot where a pitch/formant stage or WASM
 * voice module plugs in.
 */
function transformAudioData(
	chunk: AudioData,
	gain: number
): AudioData {
	if (gain === 1 || chunk.format !== "f32-planar") return chunk;
	const AudioDataCtor = (globalThis as any).AudioData;
	if (typeof AudioDataCtor !== "function") return chunk;
	const planes: Float32Array[] = [];
	for (let i = 0; i < chunk.numberOfChannels; i++) {
		const alloc = chunk.allocationSize({ planeIndex: i });
		const buf = new ArrayBuffer(alloc);
		chunk.copyTo(buf, { planeIndex: i });
		const samples = new Float32Array(buf);
		scaleAudioSamples(samples, gain);
		planes.push(samples);
	}
	return new AudioDataCtor({
		format: "f32-planar",
		sampleRate: chunk.sampleRate,
		numberOfFrames: chunk.numberOfFrames,
		numberOfChannels: chunk.numberOfChannels,
		timestamp: chunk.timestamp,
		data: planes,
	}) as AudioData;
}