import { ScramjetClient } from "@client/index";
import { hashString, mulberry32 } from "@client/helpers";

// Micro-timing normalization ("anti-anti-debugger time dilation").
//
// Anti-bot engines (Kasada, Shape Security, ...) don't just look at what the
// page reads — they measure *when*. Every hook the proxy installs costs a few
// microseconds-to-milliseconds of wall clock per intercepted call, and
// detectors compare observed execution deltas against the distribution a
// real browser produces. A proxy that rewrites fetch() calls and DOM
// mutations leaves a detectable timing signature.
//
// When `normalizeTiming` is enabled we shift the page-visible clocks by a
// small, deterministic, per-session offset:
//
//   - `performance.now()`        -> real + dilation(real)
//   - `Date.now()`               -> real + dilation(real)
//   - `new Date()`               -> real + dilation(real)
//   - `performance.timeOrigin`   -> real - base   (keeps timeOrigin + now
//                                    consistent with Date.now)
//
// The dilation is a per-session base offset plus a slow deterministic sine
// drift (~1ms amplitude, ~20s period). Deltas measured by the page (t1 - t0)
// therefore differ from the real proxy-latency deltas in a way that can't be
// calibrated out, while monotonicity and the Date/performance cross-check
// stay within the jitter a native browser shows between its own clocks.

export function enabled(client: ScramjetClient): boolean {
	return client.flagEnabled("normalizeTiming");
}

export default function (client: ScramjetClient) {
	const seed = hashString(
		String(client.config.fingerprintSeed ?? "") + "|timing"
	);
	const rng = mulberry32(seed);

	// Per-session clock shift, roughly the magnitude of real-world proxy
	// rewrite latency (a few ms) so the numbers stay plausible.
	const base = (rng() - 0.5) * 8; // [-4, 4) ms
	const amplitude = 0.5 + rng() * 1.5; // [0.5, 2) ms
	const period = 15_000 + rng() * 25_000; // [15s, 40s)
	const phase = rng() * Math.PI * 2;

	// Deterministic slow drift as a function of the *real* clock, so it never
	// depends on (and can't be inverted from) page-visible time. The
	// derivative is bounded well under 1, preserving monotonicity.
	const dilation = (realMs: number): number =>
		base + amplitude * Math.sin(realMs / period + phase);

	client.Proxy("performance.now", {
		apply(ctx) {
			const real = ctx.call() as number;
			return typeof real === "number" ? real + dilation(real) : real;
		},
	});

	client.Proxy("Date.now", {
		apply(ctx) {
			const real = ctx.call() as number;
			return typeof real === "number" ? real + dilation(real) : real;
		},
	});

	client.Proxy("Date", {
		construct(ctx) {
			// `new Date()` with no arguments reads the wall clock. Shift the
			// resulting Date instance once so site code can't sidestep the
			// Date.now() wrap by constructing dates directly.
			if (ctx.args.length < 1) {
				const date = ctx.call() as Date;
				try {
					const ms = date.getTime();
					date.setTime(ms + dilation(ms));
				} catch {
					// frozen/odd Date subclass; return the real one
				}
				return date;
			}
			return ctx.call();
		},
	});

	// Shift timeOrigin the other way so performance.timeOrigin + now()
	// stays consistent with Date.now() (same relationship as a native
	// browser's wall clock vs its monotonic clock).
	client.Trap("performance.timeOrigin", {
		get(ctx) {
			const real = ctx.get() as number;
			return typeof real === "number" ? real - base : real;
		},
	});
}
