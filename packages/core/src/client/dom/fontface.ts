import { rewriteCss } from "@rewriters/css";
import { ScramjetClient } from "@client/index";

// Font-related fingerprint protection.
//
// Sites fingerprint fonts by rendering probe strings in canvas/DOM and
// measuring the result, and by enumerating installed fonts. We:
//
//   - keep `FontFace` CSS rewriting so webfonts load through the proxy,
//   - nudge `measureText` results by a deterministic per-session factor so
//     width/height-based hashes differ from the real device without breaking
//     layout (the jitter is tiny and stable within a session),
//   - add a generic `document.fonts` presence guard is left to the browser.

function hashString(str: string): number {
	let h = 5381;
	for (let i = 0; i < str.length; i++) {
		h = ((h << 5) + h + str.charCodeAt(i)) | 0;
	}
	return h >>> 0;
}

function mulberry32(seed: number): () => number {
	let s = seed;
	return function () {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export default function (client: ScramjetClient, self: Self) {
	client.Proxy("FontFace", {
		construct(ctx) {
			if (typeof ctx.args[1] !== "string") return;
			ctx.args[1] = rewriteCss(ctx.args[1], client.context, client.meta);
		},
	});

	if (!client.flagEnabled("spoofFingerprint")) return;

	// -- measureText jitter ------------------------------------------------
	const seed = hashString(
		String(self.name || "") + "|" + client.url.href + "|fonts"
	);
	const rng = mulberry32(seed);
	// per-session factor in [0.995, 1.005)
	const factorX = 1 + (rng() - 0.5) * 0.01;
	const factorY = 1 + (rng() - 0.5) * 0.01;

	client.Proxy("CanvasRenderingContext2D.prototype.measureText", {
		apply(ctx) {
			const metrics = ctx.call();
			if (!metrics) return metrics;
			const nudge = (v: number, factor: number) =>
				typeof v === "number" && Number.isFinite(v) ? v * factor : v;
			// the returned object's accessors are read-only; wrap it so the
			// site's JS still sees a measurable (slightly different) rect
			return new Proxy(metrics, {
				get(target, prop) {
					if (prop === "width") return nudge(Reflect.get(target, prop), factorX);
					if (prop === "actualBoundingBoxLeft")
						return nudge(Reflect.get(target, prop), factorY);
					if (prop === "actualBoundingBoxRight")
						return nudge(Reflect.get(target, prop), factorY);
					if (prop === "actualBoundingBoxAscent")
						return nudge(Reflect.get(target, prop), factorY);
					if (prop === "actualBoundingBoxDescent")
						return nudge(Reflect.get(target, prop), factorY);
					return Reflect.get(target, prop);
				},
				ownKeys(target) {
					return Reflect.ownKeys(target);
				},
				getOwnPropertyDescriptor(target, prop) {
					return Reflect.getOwnPropertyDescriptor(target, prop);
				},
			});
		},
	});
}