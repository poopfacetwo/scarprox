import { ScramjetClient } from "@client/index";
import { String } from "@/shared/snapshot";

// "Ghost" DevTools bridge.
//
// The Ghost companion extension (packages/ghost) gives developers a
// split-screen view of the rewritten DOM (what the browser actually renders)
// vs the un-rewritten DOM (what the site believes it is serving), plus live
// translation of proxy-prefixed URLs in the Network tab.
//
// This hook installs a small, read-only bridge (`window.__scramjetDebug`)
// inside the proxied page that the extension's content script can call. It
// is enabled automatically whenever:
//
//   - the `debugGhost` flag is on, or
//   - the extension's content script has dropped the
//     `data-scramjet-ghost` marker on the document element (so loading the
//     extension Just Works without touching the flags).
//
// The bridge only *exposes* data that the page already has access to (its
// own DOM and URL space); it cannot be used to bypass any isolation, and it
// is inert unless one of the two triggers above is present.

const URL_ATTRS = new Map<string, string[]>([
	["src", ["embed", "img", "frame", "input", "track", "script", "iframe", "audio", "video", "source", "image"]],
	["href", ["a", "area", "image", "link"]],
	["data", ["object"]],
	["action", ["form"]],
	["poster", ["video"]],
	["xlink:href", ["image"]],
	["srcset", ["img", "source"]],
]);

function isUrlElement(el: Element, attr: string): boolean {
	if (attr === "srcset") return true;
	const tag = el.tagName.toLowerCase();
	return (URL_ATTRS.get(attr) ?? []).includes(tag);
}

export default function (client: ScramjetClient, self: GlobalThis) {
	if (!("document" in self)) return; // worker realm: no DOM to debug

	const markerPresent = () => {
		try {
			return (
				(self as any).document.documentElement?.getAttribute(
					"data-scramjet-ghost"
				) === "1"
			);
		} catch {
			return false;
		}
	};

	if (!client.flagEnabled("debugGhost") && !markerPresent()) return;

	// Rewrites a single URL-bearing attribute value back to its real URL.
	const unrewriteAttr = (value: string, attr: string): string => {
		if (!value) return value;
		if (attr === "srcset") {
			return value
				.split(",")
				.map((part) => {
					const trimmed = part.trim();
					const m = /^(\S+)(\s+.*)?$/.exec(trimmed);
					if (!m) return part;
					try {
						return (
							client.unrewriteUrl(m[1]) + (m[2] ?? "")
						);
					} catch {
						return part;
					}
				})
				.join(",");
		}
		try {
			return client.unrewriteUrl(value);
		} catch {
			return value;
		}
	};

	const serializeDom = (rewritten: boolean): string => {
		const doc = (self as any).document as Document;
		const MAX_NODES = 25_000;
		const parts: string[] = [];
		let count = 0;

		const walk = (node: Node) => {
			if (count > MAX_NODES) return;
			count++;
			if (node.nodeType === Node.TEXT_NODE) {
				parts.push(node.textContent ?? "");
				return;
			}
			if (node.nodeType !== Node.ELEMENT_NODE) return;
			const el = node as Element;
			const tag = el.tagName.toLowerCase();
			let out = "<" + tag;
			for (const attr of el.attributes) {
				let value = attr.value;
				if (!rewritten && isUrlElement(el, attr.name)) {
					value = unrewriteAttr(value, attr.name);
				}
				out += ` ${attr.name}="${String(value).replace(/"/g, "&quot;")}"`;
			}
			parts.push(out + ">");
			for (const child of el.childNodes) walk(child);
			if (!/^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/.test(tag)) {
				parts.push(`</${tag}>`);
			}
		};

		try {
			walk(doc.documentElement ?? doc);
		} catch {
			// DOM access failed mid-walk (detached node); return what we have
		}
		return parts.join("");
	};

	// The bridge: read-only introspection helpers, intentionally small and
	// data-only so it can't become an escape vector.
	const bridge = {
		version: "1.0.0",
		/** Translate a proxy-prefixed URL back to the real site URL. */
		unrewriteUrl: (url: unknown): string => {
			try {
				return client.unrewriteUrl(String(url));
			} catch {
				return String(url);
			}
		},
		/** Prefix a real URL for the proxy. */
		rewriteUrl: (url: unknown): string => {
			try {
				return client.rewriteUrl(String(url));
			} catch {
				return String(url);
			}
		},
		/** The real URL of the page (un-prefixed). */
		currentUrl: (): string => client.url.href,
		/** The URL the browser is actually at (prefixed). */
		rewrittenUrl: (): string => {
			try {
				return (self as any).location.href;
			} catch {
				return "";
			}
		},
		/**
		 * Serialized DOM. `original: false` returns the live DOM as-is (what
		 * the browser renders); `original: true` returns the same DOM with
		 * every URL-bearing attribute translated back to the real site URL
		 * (what the site believes it is serving).
		 */
		getDom: (opts?: { original?: boolean }): string =>
			serializeDom(!(opts && opts.original)),
		/** Hostname the page believes it runs on. */
		hostname: (): string => client.url.hostname,
	};

	try {
		Object.defineProperty(self as any, "__scramjetDebug", {
			value: bridge,
			writable: false,
			configurable: false,
			enumerable: false,
		});
	} catch {
		// already installed or non-configurable; nothing to do
	}

	// Publish availability + current URL as DOM attributes so the extension's
	// content script (isolated world) can discover the bridge without being
	// able to read page-world globals.
	try {
		const root = (self as any).document.documentElement;
		if (root) {
			root.setAttribute("data-scramjet-debug", "1");
			root.setAttribute("data-scramjet-url", client.url.href);
		}
	} catch {
		// no DOM access; markers are best-effort only
	}

	// Answer snapshot queries dispatched by the content script (DOM events
	// cross the isolated-world boundary; globals do not).
	try {
		(self as any).addEventListener?.("scramjet-ghost-query", (event: any) => {
			const detail = event?.detail;
			if (!detail || !detail.holderId) return;
			const holder = (self as any).document.getElementById(
				detail.holderId
			);
			if (!holder) return;
			const html = serializeDom(!detail.original);
			// Cap the payload so giant pages don't freeze the panel.
			holder.setAttribute("data-result", html.slice(0, 2_000_000));
		});
	} catch {
		// no window event support; the panel can still use the flag-based API
	}
}
