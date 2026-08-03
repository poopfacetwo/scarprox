import { ScramjetClient } from "@client/index";

// Behavioral biometrics spoofing (opt-in via the `spoofBehavior` flag).
//
// Bot detectors (DataDome, Kasada, Cloudflare Turnstile, ...) no longer trust
// static TLS/header fingerprints alone; they inject JS that records the
// page's input stream and flags anomalies like:
//
//   - a click that happens without any preceding mouse movement,
//   - pointer paths that are perfectly straight (no jitter),
//   - mousemove events spaced with suspiciously even timestamps.
//
// This module makes the input stream the page's own scripts observe look
// human while the user is still doing the actual interacting:
//
//   1. Every trusted mousemove/pointermove is forwarded to the page with a
//      tiny, per-session deterministic jitter (+/- ~1px) so the pointer path
//      is never perfectly straight, and the pointer/mouse compatibility
//      streams are rewritten with the same jitter so they never disagree.
//   2. When a click arrives with no movement in the previous 250ms (a
//      classic bot signature), a short synthesized "drift" of move events
//      is dispatched first, arcing from the last known pointer position
//      into the click position.
//
// Everything is synthesized from the real input stream; no fake input is
// ever generated that the user didn't perform, and keyboard input is never
// delayed or altered (that would make typing feel broken).

function hashString(str: string): number {
	let h = 5381;
	for (let i = 0; i < str.length; i++) {
		h = ((h << 5) + h + str.charCodeAt(i)) | 0;
	}
	return h >>> 0;
}

/** mulberry32: tiny deterministic PRNG, same family as fingerprint.ts. */
function mulberry32(seed: number): () => number {
	let s = seed;
	return function () {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export function enabled(client: ScramjetClient): boolean {
	return client.flagEnabled("spoofBehavior");
}

export default function (client: ScramjetClient, self: typeof globalThis) {
	// The window may not be fully scriptable this early; the module only
	// ever runs in window contexts (dom/ modules are window-gated), so the
	// standard event APIs are always available.

	const frameName = client.descriptors.get("window.name", client.global);
	const sessionSeed = hashString(String(frameName || "") + "|" + client.url.href);
	const rng = mulberry32(sessionSeed ^ 0xa5b357c1);

	const JITTER_RANGE = 2; // max +/- px on each axis
	let jitterX = 0;
	let jitterY = 0;
	// Browsers fire pointermove then a compatibility mousemove for the same
	// physical event. Reuse the jitter for the paired event (identical real
	// coordinates) so the two streams the page sees stay consistent.
	let jitterReusedForX = NaN;
	let jitterReusedForY = NaN;

	// When the flag flips mid-session the listeners may be installed twice;
	// a marker keeps us to a single set.
	if ((self as any).$scramjet$behaviorHooked) return;
	(self as any).$scramjet$behaviorHooked = true;

	let lastMoveTime = 0;
	let lastMoveX = 0;
	let lastMoveY = 0;
	let lastDownTime = 0;

	const synthMoves = new WeakSet<MouseEvent>();
	const isTrusted = (ev: MouseEvent) => {
		try {
			return ev.isTrusted === true;
		} catch {
			return false;
		}
	};

	function dispatchMove(x: number, y: number, orig: MouseEvent) {
		let ev: MouseEvent;
		try {
			ev = new MouseEvent("mousemove", {
				clientX: x,
				clientY: y,
				button: orig.button,
				buttons: orig.buttons,
				ctrlKey: orig.ctrlKey,
				shiftKey: orig.shiftKey,
				altKey: orig.altKey,
				metaKey: orig.metaKey,
				bubbles: true,
				cancelable: true,
				view: self as unknown as Window,
			});
		} catch {
			return;
		}
		synthMoves.add(ev);
		self.dispatchEvent(ev);
	}

	function dispatchPointerMove(x: number, y: number, orig: PointerEvent) {
		let ev: PointerEvent;
		try {
			ev = new PointerEvent("pointermove", {
				clientX: x,
				clientY: y,
				button: orig.button,
				buttons: orig.buttons,
				pointerId: orig.pointerId,
				pointerType: orig.pointerType,
				isPrimary: orig.isPrimary,
				pressure: orig.pressure,
				ctrlKey: orig.ctrlKey,
				shiftKey: orig.shiftKey,
				altKey: orig.altKey,
				metaKey: orig.metaKey,
				bubbles: true,
				cancelable: true,
				view: self as unknown as Window,
			});
		} catch {
			return;
		}
		synthMoves.add(ev as unknown as MouseEvent);
		self.dispatchEvent(ev);
	}

	/** Dispatch a pointermove + compat mousemove pair at one position. */
	function dispatchMovePair(x: number, y: number, orig: PointerEvent) {
		dispatchPointerMove(x, y, orig);
		dispatchMove(x, y, orig);
	}

	// -- mousemove/pointermove: forward a jittered copy of every trusted
	// event. Both event families are rewritten with the SAME jitter so a
	// detector comparing the two coordinate streams sees no inconsistency.

	const forwardMove = (ev: MouseEvent) => {
		if (!isTrusted(ev) || synthMoves.has(ev)) return;
		// drift the jitter as a tiny random walk, biased back to the real
		// cursor so it never accumulates away from the user's pointer —
		// unless this is the compatibility mousemove that browsers fire
		// right after a pointermove with identical coordinates, in which
		// case the exact same jitter is reused so both streams agree
		if (ev.clientX === jitterReusedForX && ev.clientY === jitterReusedForY) {
			// same physical event, reuse the jitter from the pointermove
		} else {
			jitterX += (rng() - 0.5) * 2;
			jitterY += (rng() - 0.5) * 2;
			jitterX = Math.max(-JITTER_RANGE, Math.min(JITTER_RANGE, jitterX));
			jitterY = Math.max(-JITTER_RANGE, Math.min(JITTER_RANGE, jitterY));
			jitterReusedForX = ev.clientX;
			jitterReusedForY = ev.clientY;
		}

		lastMoveTime = Date.now();
		lastMoveX = ev.clientX;
		lastMoveY = ev.clientY;

		const jx = Math.round(ev.clientX + jitterX);
		const jy = Math.round(ev.clientY + jitterY);

		// the jittered copies replace the real event for everything that
		// runs after us (we are installed before any page script)
		if (ev.type === "pointermove") {
			dispatchPointerMove(jx, jy, ev as PointerEvent);
		} else {
			dispatchMove(jx, jy, ev);
		}
		ev.stopPropagation();
	};
	self.addEventListener("mousemove", forwardMove, true);
	self.addEventListener("pointermove", forwardMove, true);

	// -- mousedown/pointerdown: synthesize a drift if none preceded it ------
	// Browsers fire pointerdown then a compatibility mousedown for the same
	// physical press; only the first of the pair synthesizes the drift.

	const clickHandler = (ev: MouseEvent) => {
		if (!isTrusted(ev)) return;
		const now = Date.now();
		if (now - lastDownTime < 10) return; // compat event of the same press
		lastDownTime = now;

		const dt = now - lastMoveTime;
		if (dt > 250) {
			// arc from the last known pointer position into the click point,
			// in a few steps with slightly varying increments (humans don't
			// move in a straight line or at constant speed). Clamp the start
			// so the drift never spans more than ~40px.
			const dx = ev.clientX - lastMoveX;
			const dy = ev.clientY - lastMoveY;
			const dist = Math.hypot(dx, dy);
			const scale = Math.min(1, 40 / (dist || 1));
			let px = lastMoveX + dx * scale;
			let py = lastMoveY + dy * scale;
			const steps = 2 + Math.floor(rng() * 3);
			for (let i = 1; i <= steps; i++) {
				px = px + (ev.clientX - px) * (1 / (steps - i + 1)) + (rng() - 0.5) * 3;
				py = py + (ev.clientY - py) * (1 / (steps - i + 1)) + (rng() - 0.5) * 2;
				dispatchMovePair(Math.round(px), Math.round(py), ev as PointerEvent);
			}
		}
		lastMoveTime = now;
	};

	self.addEventListener("mousedown", clickHandler, true);
	self.addEventListener("pointerdown", clickHandler, true);
}
