// BrowserView.tsx

import {
    css,
    type Component,
    createState,
} from "dreamland/core";
import {
    CatchEscapedLinksPlugin,
    UrlWatcherPlugin,
} from "@mercuryworkshop/scramjet-utils";
import { versionInfo } from "@mercuryworkshop/scramjet";
import { cachePlugin, controller } from "..";
import { demoSettingsStore } from "../store";
import homepage from "./homepage.html?raw";
import type { Frame } from "@mercuryworkshop/scramjet-controller";

const MAX_HISTORY_ENTRIES = 100;
const MAX_SUGGESTIONS = 8;

export type BrowserTab = {
    id: string;
    url: string;
    title: string;
    favicon: string | null;
    // imperative fields, kept out of the reactive path
    frame: Frame | null;
    iframe: HTMLIFrameElement | null;
};

export const browserState = createState({
    tabs: [] as BrowserTab[],
    activeTabId: null as string | null,
    url: demoSettingsStore.homeUrl,
    frame: null as Frame | null,
});

// imperative view of the tabs so frames/iframes can live outside the reactive
// array (replacing the array would otherwise tear down DOM elements)
const tabById = new Map<string, BrowserTab>();
let framesContainer: HTMLDivElement | null = null;

function makeId(): string {
    return Math.random().toString(36).slice(2, 10);
}

function buildHomepage(): string {
    let real = homepage;
    real = real.replaceAll("{{SCRAMJET_VERSION}}", String(versionInfo.version));
    real = real.replaceAll("{{SCRAMJET_BUILD}}", String(versionInfo.build));
    real = real.replaceAll(
        "{{SCRAMJET_DATE_PRETTY}}",
        new Date(versionInfo.date).toLocaleString(undefined, {
            dateStyle: "short",
            timeStyle: "short",
        })
    );
    return `data:text/html;base64,${btoa(real)}`;
}
const homepageDataUrl = buildHomepage();

const faviconCache = new Map<string, Promise<string | null>>();

/**
 * Parse a possibly-rewritten/odd URL into a clean absolute URL ("" if invalid).
 * The URL watcher can hand over double-encoded (`https%3A%2F%2F...`) or
 * proxied (`/~/sj/<session>/<frame>/<encoded>`) forms; recover the real one.
 */
function cleanUrl(url: string): string {
	if (!url) return "";
	let candidate = url;
	// double-encoded absolute URL (scheme has %3A)
	if (/^[a-zA-Z][a-zA-Z\d+\-.]*%3A/i.test(candidate)) {
		try {
			candidate = decodeURIComponent(candidate);
		} catch {}
	}
	// proxied path form: /~/sj/<session>/<frame>/<encoded-url>
	const proxied = candidate.match(/\/~\/sj\/[^/]+\/[^/]+\/(.+)$/);
	if (proxied) {
		try {
			candidate = decodeURIComponent(proxied[1]);
		} catch {}
	}
	try {
		const u = new URL(candidate);
		if (u.protocol === "http:" || u.protocol === "https:") return u.href;
	} catch {}
	return "";
}

function faviconFor(frame: Frame, url: string): Promise<string | null> {
	const clean = cleanUrl(url);
	if (!clean) return Promise.resolve(null);
	const origin = new URL(clean).origin;
    const cached = faviconCache.get(origin);
    if (cached) return cached;
    const promise = (async () => {
        try {
            // try the site's own favicon first, then fall back to a favicon
            // service so virtually every origin produces an icon
            const candidates = [
                new URL("/favicon.ico", origin).href,
                `https://www.google.com/s2/favicons?domain=${encodeURIComponent(origin.replace(/^https?:\/\//, ""))}&sz=32`,
            ];
            for (const faviconUrl of candidates) {
                // fetch through the proxy: same-origin relative to the demo host,
                // the SW routes it to the controller transport
                const res = await fetch(frame.prefix + encodeURIComponent(faviconUrl));
                if (!res.ok) continue;
                const type = res.headers.get("content-type") ?? "";
                if (!type.startsWith("image/")) continue;
                return URL.createObjectURL(await res.blob());
            }
            return null;
        } catch {
            return null;
        }
    })();
    faviconCache.set(origin, promise);
    return promise;
}

function recordHistory(url: string) {
    const list = [...demoSettingsStore.history];
    if (list[list.length - 1] === url) return;
    list.push(url);
    if (list.length > MAX_HISTORY_ENTRIES) {
        list.splice(0, list.length - MAX_HISTORY_ENTRIES);
    }
    demoSettingsStore.history = list;
}

// replace the tab in the reactive array so mapEach bindings re-render
function patchTab(id: string, patch: Partial<BrowserTab>) {
    browserState.tabs = browserState.tabs.map((t) =>
        t.id === id ? { ...t, ...patch } : t
    );
    // keep the identity map in sync so lookups (e.g. updateTabChrome) see
    // fresh values instead of the stale object captured in closures
    const entry = tabById.get(id);
    if (entry) Object.assign(entry, patch);
}

function updateTabChrome(tab: BrowserTab) {
    // titles settle shortly after navigation completes; read them from the
    // (proxied) document when they arrive
    const frameEl = tab.iframe;
    setTimeout(() => {
        const title = frameEl?.contentDocument?.title?.trim();
        if (title) patchTab(tab.id, { title });
    }, 250);

    // patchTab replaces the object in the reactive array, so `tab` here can
    // be stale (e.g. url still "") — look up the fresh state for the favicon
    const current = tabById.get(tab.id) ?? tab;
    if (!current.favicon && current.frame && current.url) {
        void faviconFor(current.frame, current.url).then((icon) => {
            if (icon) patchTab(current.id, { favicon: icon });
        });
    }
}

function makePlugins(tab: BrowserTab) {
	const urlWatcher = new UrlWatcherPlugin((url) => {
		if (url.startsWith("data:") || url.startsWith("about:")) return;
		const clean = cleanUrl(url);
		if (!clean) {
			// eslint-disable-next-line no-console
			console.warn("[urlwatcher] unparseable url:", JSON.stringify(url));
			return;
		}
		patchTab(tab.id, { url: clean });
		if (browserState.activeTabId === tab.id) {
			browserState.url = clean;
			browserState.frame = tab.frame;
		}
		recordHistory(clean);
		updateTabChrome(tab);
	});
    const catchEscapedLinks = new CatchEscapedLinksPlugin(
        (url) => new URL(`/?goto=${encodeURIComponent(url.href)}`, location.origin).href // FIX: Added .href
    );
    return [cachePlugin, urlWatcher, catchEscapedLinks];
}

export function ensureTabFrame(tab: BrowserTab) {
    if (tab.frame) return;
    const iframe = document.createElement("iframe");
    iframe.className = "tab-iframe";
    iframe.style.cssText =
        "position:absolute; inset:0; width:100%; height:100%; border:none; background:white; display:block;";
    tab.iframe = iframe;
    framesContainer?.append(iframe);
    tab.frame = controller.createFrame(iframe, { plugins: makePlugins(tab) });
    // only hide non-active tabs; the active tab's iframe must stay visible
    // (activateTab may have run before the frame existed)
    iframe.style.display =
        tab.id === browserState.activeTabId ? "" : "none";
    iframe.src = homepageDataUrl;
}

export function activateTab(id: string) {
    const tab = tabById.get(id);
    if (!tab) return;
    browserState.activeTabId = id;
    browserState.url = tab.url;
    browserState.frame = tab.frame;
    for (const other of tabById.values()) {
        if (other.iframe) other.iframe.style.display = other.id === id ? "" : "none";
    }
}

// tell the app shell to switch to the browser view so the iframe is on screen
export function showBrowserView() {
    window.dispatchEvent(new CustomEvent("scramjet:show-browser"));
}

/** Focus + select the omnibox (used for Ctrl+L and new-tab flows). */
export function focusOmnibox() {
    const el = document.getElementById("search") as HTMLInputElement | null;
    el?.focus();
    el?.select();
}

export function openBrowserTab(id: string) {
    activateTab(id);
    showBrowserView();
}

export function newTab(url?: string): BrowserTab {
    const tab: BrowserTab = {
        id: makeId(),
        // blank by default: a fresh tab shows the homepage with an empty omnibox
        url: url ?? "",
        title: "New Tab",
        favicon: null,
        frame: null,
        iframe: null,
    };
    tabById.set(tab.id, tab);
    browserState.tabs = [...browserState.tabs, tab];
    activateTab(tab.id);
    showBrowserView();
    if (controller.isReady) {
        ensureTabFrame(tab);
    } else {
        void controller.wait().then(() => ensureTabFrame(tab));
    }
    return tab;
}

export function closeTab(id: string) {
	const idx = browserState.tabs.findIndex((t) => t.id === id);
	if (idx === -1) return;
	const tab = tabById.get(id);
	tab?.iframe?.remove();
	tabById.delete(id);
	browserState.tabs = browserState.tabs.filter((t) => t.id !== id);
	if (browserState.tabs.length === 0) {
		newTab();
	} else if (browserState.activeTabId === id) {
		const next = browserState.tabs[Math.min(idx, browserState.tabs.length - 1)];
		activateTab(next.id);
	}
}

// ---------------------------------------------------------------------------
// Bookmarks
// ---------------------------------------------------------------------------

// reactive icon cache so the bookmarks bar re-renders when a favicon arrives
const bookmarkIconsState = createState({ map: {} as Record<string, string> });

function safeOrigin(url: string): string {
	try {
		return new URL(url).origin;
	} catch {
		return "";
	}
}

/**
 * Reactive favicon for a bookmark's origin ("" while missing/loading).
 * Must be called during render.
 */
export function bookmarkIconPointer(url: string) {
	const origin = safeOrigin(url);
	return use(bookmarkIconsState.map).map((m) =>
		origin ? (m[origin] ?? "") : ""
	);
}

async function bookmarkIconFor(url: string): Promise<string | null> {
	const origin = safeOrigin(url);
	if (!origin) return null;
	if (bookmarkIconsState.map[origin] !== undefined) {
		return bookmarkIconsState.map[origin] || null;
	}
	const frame = browserState.frame ?? tabById.values().next().value?.frame ?? null;
	if (!frame) return null;
	bookmarkIconsState.map = { ...bookmarkIconsState.map, [origin]: "" };
	try {
		const faviconUrl = new URL("/favicon.ico", origin).href;
		const res = await fetch(frame.prefix + encodeURIComponent(faviconUrl));
		if (!res.ok) return null;
		const type = res.headers.get("content-type") ?? "";
		if (!type.startsWith("image/")) return null;
		const icon = URL.createObjectURL(await res.blob());
		bookmarkIconsState.map = { ...bookmarkIconsState.map, [origin]: icon };
		return icon;
	} catch {
		return null;
	}
}

/** Best-effort hostname for a URL, safe for any scheme (data:, about:, ...). */
export function bookmarkHostname(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "") || url;
	} catch {
		return url;
	}
}

function normalizedBookmarkUrl(url: string): string | null {
	const raw = url.trim();
	if (!raw) return null;
	const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw)
		? raw
		: `https://${raw}`;
	try {
		return new URL(withScheme).href;
	} catch {
		return null;
	}
}

export function isBookmarked(url: string): boolean {
	const normalized = normalizedBookmarkUrl(url);
	if (!normalized) return false;
	return demoSettingsStore.bookmarks.some(
		(b) => normalizedBookmarkUrl(b.url) === normalized
	);
}

/** Preload + cache a bookmark's favicon (used by the bookmarks bar). */
export function loadBookmarkIcon(url: string) {
	void bookmarkIconFor(url);
}

export function toggleBookmark(url: string) {
	const normalized = normalizedBookmarkUrl(url);
	if (!normalized) {
		console.warn("[bookmarks] cannot bookmark invalid URL:", url);
		return;
	}
	const existing = demoSettingsStore.bookmarks.findIndex(
		(b) => normalizedBookmarkUrl(b.url) === normalized
	);
	if (existing !== -1) {
		demoSettingsStore.bookmarks = demoSettingsStore.bookmarks.filter(
			(_, i) => i !== existing
		);
		return;
	}
	const title =
		tabById.get(browserState.activeTabId ?? "")?.title?.trim() ??
		bookmarkHostname(normalized);
	demoSettingsStore.bookmarks = [
		...demoSettingsStore.bookmarks,
		{ url: normalized, title: title || bookmarkHostname(normalized) },
	];
	void bookmarkIconFor(normalized);
}

/** Navigate the active tab (or open a new one) to a URL. */
export function navigateTab(to: string) {
	let url = to;
	const raw = url.trim();
	const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw);
	const hostlike =
		raw.includes(".") || raw.includes(":") || raw.startsWith("localhost");
	if (hasScheme) {
		url = raw;
	} else if (!/\s/.test(raw) && hostlike) {
		url = `https://${raw}`;
	} else {
		url = `https://www.google.com/search?q=${encodeURIComponent(raw)}`;
	}
	browserState.url = url;
	const tab = tabById.get(browserState.activeTabId ?? "");
	if (tab) {
		patchTab(tab.id, { url });
		if (tab.id !== browserState.activeTabId) activateTab(tab.id);
		if (tab.frame) {
			tab.frame.go(url);
		} else {
			void controller.wait().then(() => {
				ensureTabFrame(tab);
				tab.frame?.go(url);
			});
		}
	} else {
		newTab(url);
	}
	showBrowserView();
}

export const Omnibox: Component = function (cx) {
	const omniboxState = createState({ focused: false, selected: -1 });
	let currentMatches: string[] = [];

	const navigate = (to?: string) => {
		navigateTab(to ?? browserState.url);
	};

    const matches = use(
        browserState.url,
        demoSettingsStore.history,
        omniboxState.focused
    ).map(([url, history, focused]) => {
        const query = url.trim().toLowerCase();
        if (!focused || !query) {
            currentMatches = [];
            return [];
        }
        currentMatches = history
            .filter((h) => h.toLowerCase().includes(query))
            .slice(-MAX_SUGGESTIONS)
            .reverse();
        return currentMatches;
    });

    return (
        <form
            class="url-form"
            on:submit={(e: SubmitEvent) => {
                e.preventDefault();
                navigate();
            }}
        >
            <div class="browser-omnibox-shell">
                <div class="omnibox-nav" aria-hidden="true">
                    <button
                        type="button"
                        class="nav-btn"
                        on:click={() => browserState.frame?.back()}
                    >
                        <span class="material-symbols-outlined">arrow_back</span>
                    </button>
                    <button
                        type="button"
                        class="nav-btn"
                        on:click={() => browserState.frame?.forward()}
                    >
                        <span class="material-symbols-outlined">arrow_forward</span>
                    </button>
                    <button
                        type="button"
                        class="nav-btn"
                        on:click={() => browserState.frame?.reload()}
                    >
                        <span class="material-symbols-outlined">refresh</span>
                    </button>
                </div>
                <input
                    id="search"
                    class="url-input"
                    type="text"
                    value={use(browserState.url)}
                    spellcheck="false"
                    placeholder="Enter URL or search..."
                    on:focus={() => {
                        omniboxState.focused = true;
                    }}
                    on:blur={() => {
                        omniboxState.focused = false;
                        omniboxState.selected = -1;
                    }}
                    on:keydown={(e: KeyboardEvent) => {
                        if (e.key === "Escape") {
                            omniboxState.focused = false;
                            omniboxState.selected = -1;
                        } else if (e.key === "ArrowDown" && currentMatches.length) {
                            e.preventDefault();
                            omniboxState.selected =
                                (omniboxState.selected + 1) % currentMatches.length;
                        } else if (e.key === "ArrowUp" && currentMatches.length) {
                            e.preventDefault();
                            omniboxState.selected =
                                (omniboxState.selected - 1 + currentMatches.length) %
                                currentMatches.length;
                        } else if (e.key === "Enter" && omniboxState.selected >= 0) {
                            e.preventDefault();
                            navigate(currentMatches[omniboxState.selected]);
                        }
                    }}
                />
				<button
					type="button"
					class={use(browserState.url).map((url) => {
						let bookmarked = false;
						try {
							bookmarked = isBookmarked(url);
						} catch {}
						return `bookmark-btn ${bookmarked ? "active" : ""}`;
					})}
					title={use(browserState.url).map((url) => {
						try {
							return isBookmarked(url)
								? "Remove bookmark (Ctrl+D)"
								: "Bookmark this page (Ctrl+D)";
						} catch {
							return "Bookmark this page";
						}
					})}
					on:click={(e: MouseEvent) => {
						e.preventDefault();
						try {
							toggleBookmark(browserState.url);
						} catch {}
					}}
				>
					<span
						class={use(browserState.url).map((url) => {
							let bookmarked = false;
							try {
								bookmarked = isBookmarked(url);
							} catch {}
							return `material-symbols-outlined bookmark-glyph ${
								bookmarked ? "filled" : ""
							}`;
						})}
					>
						star
					</span>
				</button>
				<div
					class="omnibox-autocomplete"
                    style={matches.map((m) => (m.length ? "" : "display:none"))}
                >
                    {matches.mapEach((match, i) => (
                        <button
                            type="button"
                            class={use(omniboxState.selected).map((selected) =>
                                `autocomplete-item ${selected === i ? "selected" : ""}`
                            )}
                            on:mousedown={(e: MouseEvent) => {
                                e.preventDefault();
                                navigate(match);
                            }}
                        >
                            <span class="autocomplete-host">
                                {new URL(match).hostname}
                            </span>
                            <span class="autocomplete-url">{match}</span>
                        </button>
                    ))}
                </div>
            </div>
        </form>
    );
};
Omnibox.style = css`
    :scope {
        display: flex;
        align-items: center;
        /*padding: 0.25em 0.45em;*/
        background: #0f0f0f;
        border-bottom: 1px solid #2a2a2a;
        min-width: 0;
        width: 100%;
    }
    .browser-omnibox-shell {
        display: flex;
        width: 100%;
        align-items: center;
        gap: 0.35em;
        min-width: 0;
        border: 0;
        background: transparent;
        padding: 0;
        flex: 1;
        position: relative;
    }
    .omnibox-nav {
        display: flex;
        align-items: center;
        gap: 0.15em;
        padding-right: 0.25em;
        border-right: 1px solid #2a2a2a;
    }
    .nav-btn {
        border: 0;
        background: transparent;
        color: #8f8f8f;
        width: 1.5em;
        height: 1.5em;
        padding: 0;
        border-radius: 3px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    }
	.nav-btn:hover {
		background: #1f1f1f;
		color: #d0d0d0;
	}
	.bookmark-btn {
		border: 0;
		background: transparent;
		color: #8f8f8f;
		width: 1.6em;
		height: 1.6em;
		padding: 0;
		border-radius: 3px;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
	}
	.bookmark-btn:hover {
		background: #1f1f1f;
		color: #d0d0d0;
	}
	.bookmark-btn.active {
		color: #f7d154;
	}
	.bookmark-btn .bookmark-glyph {
		font-variation-settings:
			"OPSZ" 20,
			"wght" 300,
			"FILL" 0,
			"GRAD" 0;
	}
	.bookmark-btn .bookmark-glyph.filled {
		font-variation-settings:
			"OPSZ" 20,
			"wght" 300,
			"FILL" 1,
			"GRAD" 0;
	}
    .browser-omnibox-shell .material-symbols-outlined {
        font-size: 15px !important;
        line-height: 1 !important;
        font-variation-settings:
            "OPSZ" 20,
            "wght" 300,
            "FILL" 0,
            "GRAD" 0;
    }
    .url-input {
        box-sizing: border-box;
        width: 100%;
        padding: 0.22em 0.18em;
        font-size: 0.9em;
        border: 1px solid transparent;
        border-radius: 3px;
        background: transparent;
        color: #e5e7eb;
        outline: none;
    }
    .url-input::placeholder {
        color: #6f7680;
    }
    .omnibox-autocomplete {
        position: absolute;
        top: 100%;
        left: 0;
        right: 0;
        z-index: 100;
        background: #151515;
        border: 1px solid #2a2a2a;
        border-radius: 3px;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.5);
        max-height: 280px;
        overflow-y: auto;
    }
    .autocomplete-item {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        width: 100%;
        padding: 0.35em 0.55em;
        border: 0;
        background: transparent;
        color: #d6d9de;
        cursor: pointer;
        text-align: left;
        gap: 0.1em;
    }
    .autocomplete-item:hover,
    .autocomplete-item.selected {
        background: #232323;
    }
    .autocomplete-host {
        font-size: 0.82em;
        color: #7aa2f7;
    }
    .autocomplete-url {
        font-size: 0.78em;
        color: #6f7680;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 100%;
    }
`;

const BrowserView: Component<
    {
        active: boolean;
    },
    {},
    {
        framesContainer: HTMLDivElement;
    }
> = function (cx) {
    cx.mount = async () => {
        await controller.wait();
        framesContainer = this.framesContainer;
        if (browserState.tabs.length === 0) {
            newTab();
        }
        const first = tabById.get(browserState.tabs[0]?.id ?? "");
        if (first && !first.frame) {
            ensureTabFrame(first);
            activateTab(first.id);
        }

        let goto = new URL(location.href).searchParams.get("goto");
        if (goto) {
            // FIX: Use the currently active tab instead of just the first tab
            const activeId = browserState.activeTabId;
            const targetTab = activeId ? tabById.get(activeId) : first;
            
            if (targetTab) {
                ensureTabFrame(targetTab);
                targetTab.frame?.go(goto);
            } else {
                newTab(goto);
            }
            history.replaceState(null, "", location.href.split("?")[0]);
        }
    };

    return (
        <div
            class={use(this.active).map(
                (active) => `tab-panel browser-view ${active ? "active" : ""}`
            )}
        >
            <div this={use(this.framesContainer)} class="frames-container"></div>
        </div>
    );
};

BrowserView.style = css`
    :scope {
        flex: 1;
        width: 100%;
        min-width: 0;
        min-height: 0;
        display: none;
        flex-direction: column;
        position: relative;
    }
    :scope.active {
        display: flex;
    }

    .frames-container {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        width: 100%;
        background: #000;
        border-bottom: 2px solid #1a1a1a;
    }

    .tab-iframe {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        width: 100%;
        height: 100%;
        background: white;
        border: none;
        display: block;
    }
`;

export default BrowserView;