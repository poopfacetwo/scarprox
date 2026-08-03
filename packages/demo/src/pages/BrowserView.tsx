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
function faviconFor(frame: Frame, url: string): Promise<string | null> {
    const origin = new URL(url).origin;
    const cached = faviconCache.get(origin);
    if (cached) return cached;
    const promise = (async () => {
        try {
            const faviconUrl = new URL("/favicon.ico", origin).href;
            // fetch through the proxy: same-origin relative to the demo host,
            // the SW routes it to the controller transport
            const res = await fetch(frame.prefix + encodeURIComponent(faviconUrl));
            if (!res.ok) return null;
            const type = res.headers.get("content-type") ?? "";
            if (!type.startsWith("image/")) return null;
            return URL.createObjectURL(await res.blob());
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
}

function updateTabChrome(tab: BrowserTab) {
    // titles settle shortly after navigation completes; read them from the
    // (proxied) document when they arrive
    const frameEl = tab.iframe;
    setTimeout(() => {
        const title = frameEl?.contentDocument?.title?.trim();
        if (title) patchTab(tab.id, { title });
    }, 250);

    if (!tab.favicon && tab.frame) {
        void faviconFor(tab.frame, tab.url).then((icon) => {
            if (icon) patchTab(tab.id, { favicon: icon });
        });
    }
}

function makePlugins(tab: BrowserTab) {
    const urlWatcher = new UrlWatcherPlugin((url) => {
        if (url.startsWith("data:") || url.startsWith("about:")) return;
        patchTab(tab.id, { url });
        if (browserState.activeTabId === tab.id) {
            browserState.url = url;
            browserState.frame = tab.frame;
        }
        recordHistory(url);
        updateTabChrome(tab);
    });
    const catchEscapedLinks = new CatchEscapedLinksPlugin(
        (url) => new URL(`/?goto=${encodeURIComponent(url.href)}`, location.origin)
    );
    return [cachePlugin, urlWatcher, catchEscapedLinks];
}

export function ensureTabFrame(tab: BrowserTab) {
    if (tab.frame) return;
    const iframe = document.createElement("iframe");
    iframe.className = "tab-iframe";
    tab.iframe = iframe;
    framesContainer?.append(iframe);
    tab.frame = controller.createFrame(iframe, { plugins: makePlugins(tab) });
    iframe.style.display = "none";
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

export function newTab(url?: string): BrowserTab {
    const tab: BrowserTab = {
        id: makeId(),
        url: url ?? demoSettingsStore.homeUrl,
        title: "New Tab",
        favicon: null,
        frame: null,
        iframe: null,
    };
    tabById.set(tab.id, tab);
    browserState.tabs = [...browserState.tabs, tab];
    activateTab(tab.id);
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

export const Omnibox: Component = function (cx) {
    const omniboxState = createState({ focused: false, selected: -1 });
    let currentMatches: string[] = [];

    const navigate = (to?: string) => {
        let url = to ?? browserState.url;
        if (!url.startsWith("http")) {
            url = `https://${url}`;
        }
        browserState.url = url;
        demoSettingsStore.homeUrl = url;
        const tab = tabById.get(browserState.activeTabId ?? "");
        if (tab) {
            patchTab(tab.id, { url });
            tab.frame?.go(url);
        } else {
            newTab(url);
        }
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
        if (goto && first) {
            first.frame?.go(goto);
            history.replaceState(null, "", location.href.split("?")[0]);
        }
    };

    return (
        <div
            class={use(this.active).map(
                (active) => `tab-panel browser-view ${active ? "active" : ""}`
            )}
        >
            <div class="tab-strip">
                {use(browserState.tabs).mapEach((tab) => (
                    <button
                        type="button"
                        class={use(browserState.activeTabId).map((id) =>
                            `tab-item ${id === tab.id ? "active" : ""}`
                        )}
                        on:click={() => activateTab(tab.id)}
                        title={tab.url}
                    >
                        {tab.favicon ? (
                            <img class="tab-favicon" src={tab.favicon} alt="" />
                        ) : (
                            <span class="tab-favicon-placeholder" />
                        )}
                        <span class="tab-title">{tab.title}</span>
                        <span
                            class="tab-close"
                            on:click={(e: MouseEvent) => {
                                e.stopPropagation();
                                closeTab(tab.id);
                            }}
                        >
                            <span class="material-symbols-outlined">close</span>
                        </span>
                    </button>
                ))}
                <button
                    type="button"
                    class="tab-new"
                    on:click={() => newTab()}
                    title="New tab (Ctrl+T)"
                >
                    <span class="material-symbols-outlined">add</span>
                </button>
            </div>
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

    .tab-strip {
        display: flex;
        align-items: center;
        gap: 2px;
        padding: 2px 4px 0;
        background: #0a0a0a;
        border-bottom: 1px solid #2a2a2a;
        overflow-x: auto;
        flex-shrink: 0;
        position: relative;
        z-index: 1;
    }
    .tab-item {
        display: inline-flex;
        align-items: center;
        gap: 0.35em;
        max-width: 200px;
        min-width: 90px;
        padding: 0.2em 0.35em;
        border: 1px solid transparent;
        border-bottom: 0;
        border-radius: 4px 4px 0 0;
        background: transparent;
        color: #a8a8a8;
        cursor: pointer;
        font-size: 0.78em;
        line-height: 1.2;
        white-space: nowrap;
        overflow: hidden;
    }
    .tab-item:hover {
        background: #161616;
    }
    .tab-item.active {
        background: #1f1f1f;
        color: #fff;
        border-color: #2a2a2a;
    }
    .tab-favicon {
        width: 14px;
        height: 14px;
        flex-shrink: 0;
        object-fit: contain;
    }
    .tab-favicon-placeholder {
        width: 14px;
        height: 14px;
        flex-shrink: 0;
        border-radius: 3px;
        background: #2a2a2a;
    }
    .tab-title {
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .tab-close {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 14px;
        height: 14px;
        border-radius: 3px;
        margin-left: auto;
        flex-shrink: 0;
    }
    .tab-close:hover {
        background: #3a3a3a;
    }
    .tab-close .material-symbols-outlined {
        font-size: 12px !important;
    }
    .tab-new {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        flex-shrink: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: #8f8f8f;
        cursor: pointer;
    }
    .tab-new:hover {
        background: #1f1f1f;
        color: #d0d0d0;
    }
    .tab-new .material-symbols-outlined {
        font-size: 14px !important;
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