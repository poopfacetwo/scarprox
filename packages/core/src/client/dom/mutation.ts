import { ScramjetClient } from "@client/index";

// DOM MutationObserver sweep.
//
// The attribute traps cover every *API* path a page can use to set a URL
// attribute, but there are edge paths that never route through them (nodes
// adopted from other documents, framework internals that walk around the
// wrappers, `Object.defineProperty` shenanigans, ...). As a final net we
// watch the live DOM and re-check elements as they appear for URL attributes
// that still hold unrewritten values, fixing them in place.
//
// Rewritten values always start with the proxy prefix, so a value that
// doesn't is unambiguously stale. We write through the *native* setAttribute
// (bypassing the trap) so a value can never get double-rewritten.

const URL_ATTRS = [
	"src",
	"href",
	"data",
	"action",
	"formaction",
	"poster",
	"background",
	"cite",
	"longdesc",
	"srcset",
];

// Bail out once a single flush has processed this many elements; the next
// mutation flush picks up where the page left off. Keeps the sweep cheap on
// busy dynamic pages (React-style churn) while still catching everything
// eventually.
const MAX_ELEMENTS_PER_FLUSH = 200;

function valueNeedsRewrite(client: ScramjetClient, value: string): boolean {
	if (!value) return false;
	if (value.startsWith("#") || value.startsWith("?")) return false;
	if (value.startsWith(client.context.prefix.href)) return false;
	for (const scheme of ["data:", "blob:", "javascript:", "mailto:", "about:"]) {
		if (value.startsWith(scheme)) return false;
	}
	return true;
}

function rewriteAttrValue(
	client: ScramjetClient,
	attr: string,
	value: string
): string {
	if (attr === "srcset") {
		// "url 1x, url2 2x" — rewrite each candidate's URL part.
		return value
			.split(",")
			.map((entry) => {
				const trimmed = entry.trim();
				if (!valueNeedsRewrite(client, trimmed)) return entry;
				const sep = /\s/.exec(trimmed)?.index ?? -1;
				if (sep === -1) return client.rewriteUrl(trimmed);
				return (
					client.rewriteUrl(trimmed.slice(0, sep)) + trimmed.slice(sep)
				);
			})
			.join(",");
	}
	return client.rewriteUrl(value);
}

export function enabled(client: ScramjetClient): boolean {
	// This is a correction net for URLs that slipped through the traps; it
	// only ever rewrites values that are provably unrewritten, so it's safe
	// to leave on unconditionally.
	return true;
}

export default function (client: ScramjetClient) {
	const doc = client.global.document;
	if (!doc) return;

	const scanElement = (element: Element, budget: { left: number }) => {
		if (budget.left <= 0) return;
		budget.left--;

		for (const attr of URL_ATTRS) {
			let value: string | null;
			try {
				value = client.natives.call(
					"Element.prototype.getAttribute",
					element,
					attr
				) as string | null;
			} catch {
				continue;
			}
			if (typeof value !== "string") continue;
			if (!valueNeedsRewrite(client, value)) continue;

			const rewritten = rewriteAttrValue(client, attr, value);
			if (rewritten === value) continue;

			try {
				client.natives.call(
					"Element.prototype.setAttribute",
					element,
					attr,
					rewritten
				);
			} catch {
				// ignore; the element may have been detached mid-scan
			}
		}

		const children = element.childNodes;
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (child && child.nodeType === 1) {
				scanElement(child as Element, budget);
			}
		}
	};

	let observer: MutationObserver | null = null;
	try {
		observer = new MutationObserver((mutations) => {
			try {
				const budget = { left: MAX_ELEMENTS_PER_FLUSH };
				for (const mutation of mutations) {
					if (budget.left <= 0) break;
					for (let i = 0; i < mutation.addedNodes.length; i++) {
						const node = mutation.addedNodes[i];
						if (node && node.nodeType === 1) {
							scanElement(node as Element, budget);
						}
					}
				}
			} catch (e) {
				// The sweep must never break the page.
				console.error("[scramjet] mutation sweep failed:", e);
			}
		});
		observer.observe(doc, { childList: true, subtree: true });
	} catch (e) {
		// No DOM access at hook time; give up silently rather than break the
		// frame. Everything still goes through the regular attribute traps.
		console.error("[scramjet] mutation sweep unavailable:", e);
	}
}
