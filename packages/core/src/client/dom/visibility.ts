import { ScramjetClient } from "@client/index";
import {
	Array_from,
	Object_defineProperty,
	Object_keys,
} from "@/shared/snapshot";

// Visual DOM diffing / anti-anti-adblock (opt-in via the `spoofVisibility`
// flag, off by default).
//
// Ad-block detectors that keep the ad slots on the page and then *measure*
// whether anything rendered (DataDome, many publisher anti-adblock suites)
// share one bad assumption: a blocked ad renders as a zero-size or off-margin
// box that `getBoundingClientRect` / `IntersectionObserver` honestly report.
// They use that geometry to conclude "the ad never showed, punish the user".
//
// For every element matching the ad-container policy this module makes the
// page *see* a stable, in-viewport, non-zero layout box:
//
//	 1. `getBoundingClientRect` / `getClientRects` return a deterministic
//			per-element DOMRect planted inside the viewport (sized from the real
//			layout rect when it is non-zero), never the true off-screen box.
//	 2. `IntersectionObserver` reports those elements as fully intersecting,
//			shadowing the entry fields the page reads back.
//	 3. `checkVisibility` reports `true` for them.
//
// A best-effort "ghost render" additionally clones matched containers into a
// hidden off-screen bucket so sites that screenshot the ad area (Canvas /
// html2canvas-style) sample real painted pixels instead of an empty hole; the
// clone is kept in sync with the original via a mirrored MutationObserver.
//
// Everything is a pure passthrough for elements that don't match the policy —
// the hook never invents geometry the site didn't ask for.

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

export const AD_CONTAINER_HINTS = [
	/\badsbygoogle\b/i,
	/\badslot\b/i,
	/\bad-container\b|\bad_?container\b/i,
	/\badvert(isement|ising|ised)?\b/i,
	/\bsponsored\b/i,
	/\bdoubleclick\b/i,
	/\bgoogle_ads\b/i,
	/\bgoogle_ads_iframe\b/i,
	/\bdfp[-_]?ad\b/i,
	/\bdfp[-_]?\d+\b/i,
];

// data attributes a publisher tags a real ad container with (Google AdSense,
// Amazon, Taboola, ...)
const AD_DATA_ATTRS =
	/^data-(ad|adsbygoogle|aa|amzn|outbrain|taboola|dianomi)/i;

function matchesAdPolicy(el: Element): boolean {
	const tagName = el.tagName;
	if (
		!tagName ||
		(tagName !== "INS" &&
			tagName !== "DIV" &&
			tagName !== "IFRAME" &&
			tagName !== "SECTION")
	) {
		return false;
	}
	if (tagName === "INS") {
		// <ins class="adsbygoogle" data-ad-client=...> is the canonical AdSense slot
		try {
			if (
				el.hasAttribute("data-ad-client") ||
				el.hasAttribute("data-ad-slot")
			) {
				return true;
			}
		} catch {}
	}
	const id = el.id || "";
	const cls =
		typeof (el as HTMLElement).className === "string"
			? ((el as HTMLElement).className as string)
			: "";
	const haystack = `${id} ${cls}`;
	for (let i = 0; i < AD_CONTAINER_HINTS.length; i++) {
		if (AD_CONTAINER_HINTS[i].test(haystack)) return true;
	}
	for (let i = 0; i < el.attributes.length; i++) {
		const name = el.attributes[i].name;
		if (AD_DATA_ATTRS.test(name)) return true;
	}
	return false;
}

export function enabled(client: ScramjetClient): boolean {
	return client.flagEnabled("spoofVisibility");
}

export default function (client: ScramjetClient, self: typeof globalThis) {
	if ((self as any).$scramjet$visibilityHooked) return;
	(self as any).$scramjet$visibilityHooked = true;

	const doc = (self as unknown as Window).document;

	const frameName = client.descriptors.get("window.name", client.global);
	const sessionSeed = hashString(`${frameName || ""}|${client.url.href}`);

	const realRects = new WeakMap<Element, DOMRect>();
	const ghostMirrors = new WeakMap<Element, Element>();
	const ghosted = new WeakSet<Element>();
	const observerCache = new WeakMap<Element, MutationObserver>();

	// ------------------------------------------------------------------
	// geometry spoofing
	// ------------------------------------------------------------------

	function fakeClientRect(el: Element): DOMRect {
		const seeded = realRects.get(el);
		if (seeded) return seeded;
		const innerW = (self as unknown as Window).innerWidth || 1280;
		const innerH = (self as unknown as Window).innerHeight || 720;
		const fallbackW = 300;
		const fallbackH = 250;

		// size from the real layout when it has any; otherwise a standard
		// display-ad box (a zero-size box is exactly what detectors flag)
		const htm = el as HTMLElement;
		let w = htm.clientWidth || htm.offsetWidth || fallbackW;
		let h = htm.clientHeight || htm.offsetHeight || fallbackH;
		w = Math.max(1, Math.min(w, innerW));
		h = Math.max(1, Math.min(h, innerH));

		const rng = mulberry32(
			sessionSeed ^ hashString(el.tagName + "|" + el.id + "|" + el.className),
		);
		const x = Math.floor(rng() * Math.max(1, innerW - w));
		const y = Math.floor(rng() * Math.max(1, innerH - h));
		const rect = new self.DOMRect(x, y, w, h);
		realRects.set(el, rect);
		return rect;
	}

	function shadowEntry(
		entry: IntersectionObserverEntry,
	): IntersectionObserverEntry {
		if (!entry || !entry.target || !matchesAdPolicy(entry.target)) return entry;
		const rect = fakeClientRect(entry.target);
		try {
			const patch: Record<string, unknown> = {
				isIntersecting: true,
				intersectionRatio: 1,
				boundingClientRect: rect,
				intersectionRect: rect,
				rootBounds: rect,
			};
			for (const key of Object_keys(patch)) {
				Object_defineProperty(entry, key, {
					configurable: true,
					enumerable: true,
					writable: true,
					value: patch[key],
				});
			}
		} catch {}
		return entry;
	}

	// ------------------------------------------------------------------
	// ghost render: mirror matched containers into a hidden bucket
	// ------------------------------------------------------------------

	let ghostBucket: HTMLElement | null = null;
	function ensureGhostBucket(): HTMLElement | null {
		if (ghostBucket) return ghostBucket;
		if (!doc || !doc.documentElement) return null;
		ghostBucket = doc.createElement("div");
		ghostBucket.id = "__scramjet_ghost_bucket";
		ghostBucket.setAttribute("aria-hidden", "true");
		ghostBucket.setAttribute("data-scramjet-ghost", "1");
		ghostBucket.style.cssText =
			"position:fixed;top:-9999px;left:0;margin:0;padding:0;border:0;" +
			"visibility:visible;overflow:hidden;pointer-events:none;z-index:-1;";
		doc.documentElement.appendChild(ghostBucket);
		return ghostBucket;
	}

	function mirrorMutation(
		el: Element,
		clone: Element,
		mutations: MutationRecord[],
	) {
		for (const mutation of mutations) {
			try {
				if (mutation.type === "childList") {
					for (const child of Array_from(mutation.removedNodes)) {
						const index = originalIndex(el, child);
						if (index !== -1 && clone.childNodes[index]) {
							clone.removeChild(clone.childNodes[index]);
						}
					}
					for (const child of Array_from(mutation.addedNodes)) {
						const index = originalIndex(el, child);
						const copy = child.cloneNode(true) as Element;
						copy.removeAttribute?.("id");
						const at = Math.min(index, clone.childNodes.length);
						clone.insertBefore(copy, clone.childNodes[at] ?? null);
					}
				} else if (mutation.type === "attributes") {
					if (mutation.attributeName === null) continue;
					const value = (el as Element).getAttribute(mutation.attributeName);
					if (value === null) clone.removeAttribute(mutation.attributeName);
					else clone.setAttribute(mutation.attributeName, value);
				} else if (mutation.type === "characterData") {
					if (clone.firstChild) {
						clone.firstChild.textContent = mutation.target.textContent;
					}
				}
			} catch {}
		}
	}

	function originalIndex(el: Element, node: Node): number {
		return Array_from(el.childNodes).indexOf(node as ChildNode);
	}

	function maybeGhostRender(el: Element) {
		if (ghosted.has(el)) return;
		const tagName = el.tagName;
		// iframes can't be re-painted by cloning (their src must re-load), so
		// geometry spoofing alone handles them; skip to avoid dead mirrors
		if (tagName === "IFRAME") {
			ghosted.add(el);
			return;
		}
		const bucket = ensureGhostBucket();
		if (!bucket || el.ownerDocument !== doc) return;
		ghosted.add(el);
		try {
			const rect = fakeClientRect(el);
			bucket.style.width = `${rect.width}px`;
			bucket.style.height = `${rect.height}px`;
			const clone = el.cloneNode(true) as Element;
			clone.removeAttribute?.("id");
			bucket.appendChild(clone);
			ghostMirrors.set(el, clone);

			const observer = new MutationObserver((mutations) => {
				mirrorMutation(el, clone, mutations);
			});
			observer.observe(el, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeOldValue: false,
				characterData: true,
			});
			observerCache.set(el, observer);
		} catch {}
	}

	function sweepForAds(root: ParentNode) {
		if (!root || !root.querySelectorAll) return;
		let nodes: NodeListOf<Element>;
		try {
			nodes = root.querySelectorAll("div, ins, section, iframe");
		} catch {
			return;
		}
		// every matching container lands in the hidden bucket for painting
		for (let i = 0; i < nodes.length; i++) {
			const el = nodes[i];
			if (matchesAdPolicy(el)) maybeGhostRender(el);
		}
	}

	// new matches land as the page grows; observe the document subtree lazily
	try {
		const docObserver = new MutationObserver((mutations) => {
			for (const mutation of mutations) {
				for (const node of mutation.addedNodes) {
					if (node.nodeType === 1) {
						const el = node as Element;
						if (matchesAdPolicy(el)) maybeGhostRender(el);
						else if ((el as ParentNode).querySelectorAll) {
							sweepForAds(el as ParentNode);
						}
					}
				}
			}
		});
		if (doc?.documentElement) {
			docObserver.observe(doc, { childList: true, subtree: true });
		}
	} catch {}

	// ------------------------------------------------------------------
	// API traps
	// ------------------------------------------------------------------

	client.Proxy("Element.prototype.getBoundingClientRect", {
		apply(ctx) {
			const el = ctx.this as Element;
			if (!el || !matchesAdPolicy(el)) return;
			const real = ctx.call() as DOMRect;
			if (!real) return;
			const fake = fakeClientRect(el);
			ctx.return(fake);
		},
	});

	client.Proxy("Element.prototype.getClientRects", {
		apply(ctx) {
			const el = ctx.this as Element;
			if (!el || !matchesAdPolicy(el)) return;
			ctx.call();
			const rect = fakeClientRect(el);
			const list = [rect] as DOMRectList & DOMRect[];
			(list as unknown as { item: (i: number) => DOMRect }).item = (
				i: number,
			) => (i === 0 ? rect : (null as unknown as DOMRect));
			ctx.return(list);
		},
	});

	client.Proxy(
		[
			"Element.prototype.checkVisibility",
			"HTMLElement.prototype.checkVisibility",
		],
		{
			apply(ctx) {
				const el = ctx.this as Element;
				if (!el || !matchesAdPolicy(el)) return;
				try {
					ctx.call();
				} catch {}
				ctx.return(true);
			},
		},
	);

	client.Proxy("IntersectionObserver", {
		construct(ctx) {
			const cb = ctx.args[0];
			if (typeof cb !== "function") return;
			const wrapped = (
				entries: IntersectionObserverEntry[],
				observer: IntersectionObserver,
			) => cb(entries.map(shadowEntry), observer);
			ctx.args[0] = wrapped;
			// the real constructor runs with the wrapped callback so the
			// returned observer instance is native and statements like
			// `observer instanceof IntersectionObserver` stay true.
		},
	});

	// prime the ghost bucket after first paint so styles/layout exist
	try {
		const queueGhost = () => {
			if (doc?.documentElement) sweepForAds(doc);
		};
		if (doc?.readyState === "complete" || doc?.readyState === "interactive") {
			queueGhost();
		} else {
			doc?.addEventListener?.("DOMContentLoaded", queueGhost, { once: true });
		}
	} catch {}
}
