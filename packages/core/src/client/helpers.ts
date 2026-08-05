import { Object_getOwnPropertyDescriptor } from "@/shared/snapshot";

export function getOwnPropertyDescriptorHandler(target, prop) {
	const realDescriptor = Object_getOwnPropertyDescriptor(target, prop);

	return realDescriptor;
}

// ---------------------------------------------------------------------------
// Deterministic noise utilities shared by the fingerprinting hooks (canvas,
// WebGL, WebGPU, WebCodecs, timing). All values are seeded per session so a
// page sees stable-but-fake fingerprints within a session, and different
// fingerprints across sessions/devices.
// ---------------------------------------------------------------------------

/** FNV-1a style string hash -> uint32. */
export function hashString(str: string): number {
	let h = 5381;
	for (let i = 0; i < str.length; i++) {
		h = ((h << 5) + h + str.charCodeAt(i)) | 0;
	}
	return h >>> 0;
}

/** mulberry32: tiny deterministic PRNG, good enough for noise. */
export function mulberry32(seed: number): () => number {
	let s = seed;
	return function () {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Pick a random entry from `options` deterministically.
 */
export function seededPick<T>(rng: () => number, options: readonly T[]): T {
	return options[Math.floor(rng() * options.length) % options.length];
}

/** Clamp helper so spoofed values stay in sane ranges. */
export function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}
