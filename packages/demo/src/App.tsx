// App.tsx

import { css, type Component } from "dreamland/core";
import FlagEditor from "./components/FlagEditor";
import BrowserView from "./pages/BrowserView";
import RequestViewer from "./pages/RequestViewer";
import PlaygroundView from "./pages/Playground";
import SettingsView from "./pages/SettingsPage";
import PerformanceView from "./pages/PerformanceView";
import PersonasView from "./pages/PersonasPage";
import ImpersonateView from "./pages/ImpersonateView";
import GhostPage from "./pages/GhostPage";
import { Omnibox, bookmarkHostname, bookmarkIconPointer, browserState, closeTab, focusOmnibox, loadBookmarkIcon, navigateTab, newTab, openBrowserTab, toggleBookmark } from "./pages/BrowserView";
import { requestsState } from "./pages/RequestViewer";
import { demoSettingsStore } from "./store";
import { initPersonaStore } from "./persona";

const App: Component<
	{},
	{},
	{
		activeTab: "browser" | "requests" | "playground" | "settings" | "perf" | "personas" | "network" | "ghost";
	}
> = function (cx) {
	this.activeTab ??= "browser";

	cx.mount = () => {
		initPersonaStore();
		addEventListener("keydown", (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey)) return;
			const key = e.key.toLowerCase();
			if (key === "l") {
				e.preventDefault();
				focusOmnibox();
			} else if (key === "t") {
				e.preventDefault();
				newTab();
				focusOmnibox();
			} else if (key === "w") {
				e.preventDefault();
				closeTab(
					browserState.activeTabId ??
						browserState.tabs[0]?.id ??
						""
				);
			} else if (key === "d") {
				e.preventDefault();
				try {
					toggleBookmark(browserState.url);
				} catch {}
			}
		});
		addEventListener("scramjet:show-browser", () => {
			this.activeTab = "browser";
		});
		for (const bookmark of demoSettingsStore.bookmarks) {
			loadBookmarkIcon(bookmark.url);
		}
	};
	return (
		<div>
			<div class="top-bar">
				<div class="tab-bar">
					<button
						class={use(this.activeTab).map(
							(tab) => `tab-button ${tab === "browser" ? "active" : ""}`
						)}
						on:click={() => {
							this.activeTab = "browser";
						}}
					>
						Browser
					</button>
					<button
						class={use(this.activeTab).map(
							(tab) => `tab-button ${tab === "requests" ? "active" : ""}`
						)}
						on:click={() => {
							this.activeTab = "requests";
						}}
					>
						Requests{" "}
						{use(requestsState.requests).map((requests) =>
							requests.length ? `(${requests.length})` : ""
						)}
					</button>
					<button
						class={use(this.activeTab).map(
							(tab) => `tab-button ${tab === "playground" ? "active" : ""}`
						)}
						on:click={() => {
							this.activeTab = "playground";
						}}
					>
						Playground
					</button>
					<button
						class={use(this.activeTab).map(
							(tab) => `tab-button ${tab === "settings" ? "active" : ""}`
						)}
						on:click={() => {
							this.activeTab = "settings";
						}}
					>
						Settings
					</button>
					<button
						class={use(this.activeTab).map(
							(tab) => `tab-button ${tab === "perf" ? "active" : ""}`
						)}
						on:click={() => {
							this.activeTab = "perf";
						}}
					>
						Performance
					</button>
					<button
						class={use(this.activeTab).map(
							(tab) => `tab-button ${tab === "personas" ? "active" : ""}`
						)}
						on:click={() => {
							this.activeTab = "personas";
						}}
					>
						Personas
					</button>
					<button
						class={use(this.activeTab).map(
							(tab) => `tab-button ${tab === "network" ? "active" : ""}`
						)}
						on:click={() => {
							this.activeTab = "network";
						}}
					>
						Network
					</button>
					<button
						class={use(this.activeTab).map(
							(tab) => `tab-button ${tab === "ghost" ? "active" : ""}`
						)}
						on:click={() => {
							this.activeTab = "ghost";
						}}
					>
						Ghost
					</button>
					<Omnibox />
				</div>
				<div class="browser-tabs">
					{use(browserState.tabs).mapEach((tab) => (
						<button
							type="button"
							class={use(browserState.activeTabId).map((id) =>
								`tab-item ${id === tab.id ? "active" : ""}`
							)}
							on:click={() => openBrowserTab(tab.id)}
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
						on:click={() => {
							newTab();
							focusOmnibox();
						}}
						title="New tab (Ctrl+T)"
					>
						<span class="material-symbols-outlined">add</span>
					</button>
				</div>
				<div class="top-actions">
					<FlagEditor inline={true} />
				</div>
			</div>
			<div class="bookmarks-bar">
				<span class="bookmarks-label">Bookmarks</span>
				{use(demoSettingsStore.bookmarks).mapEach((bookmark) => (
					<div
						class="bookmark-item"
						title={bookmark.url}
						on:click={() => navigateTab(bookmark.url)}
					>
					{bookmarkIconPointer(bookmark.url).map((icon) =>
						icon ? (
							<img class="bookmark-icon" src={icon} alt="" />
						) : (
							<span class="bookmark-icon-placeholder" />
						)
					)}
						<span class="bookmark-name">
							{bookmarkHostname(bookmark.url)}
						</span>
						<span
							class="bookmark-remove"
							on:click={(e: MouseEvent) => {
								e.stopPropagation();
								toggleBookmark(bookmark.url);
							}}
							title="Remove bookmark"
						>
							<span class="material-symbols-outlined">close</span>
						</span>
					</div>
				))}
			</div>
			<div
				class={use(this.activeTab).map(
					(tab) =>
						`tab-panel browser-panel ${tab === "browser" ? "active" : ""}`
				)}
			>
				<BrowserView
					active={use(this.activeTab).map((tab) => tab === "browser")}
				/>
			</div>
			<div
				class={use(this.activeTab).map(
					(tab) =>
						`tab-panel requests-panel ${tab === "requests" ? "active" : ""}`
				)}
			>
				<RequestViewer
					active={use(this.activeTab).map((tab) => tab === "requests")}
				/>
			</div>
			<div
				class={use(this.activeTab).map(
					(tab) =>
						`tab-panel playground-panel ${tab === "playground" ? "active" : ""}`
				)}
			>
				<PlaygroundView
					active={use(this.activeTab).map((tab) => tab === "playground")}
				/>
			</div>
			<div
				class={use(this.activeTab).map(
					(tab) =>
						`tab-panel settings-tab ${tab === "settings" ? "active" : ""}`
				)}
			>
				<SettingsView />
			</div>
			<div
				class={use(this.activeTab).map(
					(tab) =>
						`tab-panel perf-panel ${tab === "perf" ? "active" : ""}`
				)}
			>
				<PerformanceView
					active={use(this.activeTab).map((tab) => tab === "perf")}
				/>
			</div>
			<div
				class={use(this.activeTab).map(
					(tab) =>
						`tab-panel personas-tab ${tab === "personas" ? "active" : ""}`
				)}
			>
				<PersonasView />
			</div>
			<div
				class={use(this.activeTab).map(
					(tab) =>
						`tab-panel network-tab ${tab === "network" ? "active" : ""}`
				)}
			>
				<ImpersonateView />
			</div>
			<div
				class={use(this.activeTab).map(
					(tab) =>
						`tab-panel ghost-tab ${tab === "ghost" ? "active" : ""}`
				)}
			>
				<GhostPage />
			</div>
		</div>
	);
};

App.style = css`
	@import url("https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20,400,0,0");

	:scope {
		width: 100vw;
		height: 100vh;
		display: flex;
		flex-direction: column;
		margin: 0;
		overflow: hidden;
		position: absolute;
		top: 0;
		left: 0;

		padding: 0;
		background: black;
		box-sizing: border-box;
	}
	.material-symbols-outlined {
		font-family: "Material Symbols Outlined";
		font-weight: normal;
		font-style: normal;
		font-size: 11px;
		line-height: 1;
		letter-spacing: normal;
		text-transform: none;
		display: inline-block;
		white-space: nowrap;
		word-wrap: normal;
		direction: ltr;
		-webkit-font-smoothing: antialiased;
	}
	.top-bar {
		display: flex;
		align-items: stretch;
		gap: 0;
		margin-bottom: 0;
		border-bottom: 1px solid #4a4a4a;
		background: #0f0f0f;
	}
	.tab-bar {
		display: flex;
		flex: 1;
		min-width: 0;
		align-items: stretch;
		gap: 0;
		overflow-x: auto;
	}
	.tab-button {
		border: 1px solid transparent;
		border-bottom: 0;
		background: transparent;
		color: #a8a8a8;
		padding: 0.24em 0.62em;
		border-radius: 0;
		cursor: pointer;
		font-size: 0.84em;
		line-height: 1.2;
		min-height: 28px;
		margin: 0;
		white-space: nowrap;
		display: inline-flex;
		align-items: center;
	}
	.tab-button:hover {
		background: #181818;
		color: #d0d0d0;
	}
	.tab-button.active {
		background: #1f1f1f;
		color: #fff;
		border-color: #4a4a4a;
		margin-bottom: -1px;
	}
	.top-actions {
		display: flex;
		align-items: center;
		margin-left: auto;
		padding: 0 0.35em;
		min-height: 28px;
	}
	.browser-tabs {
		display: flex;
		align-items: flex-end;
		gap: 0;
		padding: 0 4px;
		overflow-x: auto;
		overflow-y: hidden;
		flex: 1;
		min-width: 0;
		background: #0f0f0f;
		scrollbar-width: none;
	}
	.browser-tabs::-webkit-scrollbar {
		display: none;
	}
	.browser-tabs .tab-item {
		position: relative;
		display: inline-flex;
		align-items: center;
		gap: 0.45em;
		flex: 0 1 200px;
		min-width: 40px;
		max-width: 200px;
		height: 30px;
		padding: 0 0.55em;
		border: 0;
		border-radius: 8px 8px 0 0;
		background: #1a1a1a;
		color: #b8b8b8;
		cursor: pointer;
		font-size: 0.76em;
		line-height: 1.2;
		white-space: nowrap;
		overflow: hidden;
		transition: background 0.12s ease, color 0.12s ease;
	}
	.browser-tabs .tab-item::after {
		content: "";
		position: absolute;
		top: 0;
		left: 12px;
		right: 12px;
		height: 1px;
		background: rgba(255, 255, 255, 0.06);
	}
	.browser-tabs .tab-item:hover {
		background: #232323;
		color: #ddd;
	}
	.browser-tabs .tab-item.active {
		background: #2b2b2b;
		color: #fff;
	}
	.browser-tabs .tab-item.active::after {
		background: #f1855b;
	}
	.browser-tabs .tab-favicon {
		width: 16px;
		height: 16px;
		flex-shrink: 0;
		object-fit: contain;
	}
	.browser-tabs .tab-favicon-placeholder {
		width: 16px;
		height: 16px;
		flex-shrink: 0;
		border-radius: 4px;
		background: #333;
	}
	.browser-tabs .tab-title {
		overflow: hidden;
		text-overflow: ellipsis;
		flex: 1;
		min-width: 0;
		text-align: left;
	}
	.browser-tabs .tab-close {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 16px;
		height: 16px;
		border-radius: 50%;
		flex-shrink: 0;
		opacity: 0;
		transition: opacity 0.1s ease, background 0.1s ease;
	}
	.browser-tabs .tab-item:hover .tab-close,
	.browser-tabs .tab-item.active .tab-close {
		opacity: 1;
	}
	.browser-tabs .tab-close:hover {
		background: #4a4a4a;
	}
	.browser-tabs .tab-close .material-symbols-outlined {
		font-size: 12px !important;
	}
	.browser-tabs .tab-new {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 26px;
		height: 26px;
		margin-top: 2px;
		flex-shrink: 0;
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: #8f8f8f;
		cursor: pointer;
	}
	.browser-tabs .tab-new:hover {
		background: #232323;
		color: #d0d0d0;
	}
	.browser-tabs .tab-new .material-symbols-outlined {
		font-size: 14px !important;
	}

	.bookmarks-bar {
		display: flex;
		align-items: center;
		gap: 2px;
		padding: 2px 6px;
		overflow-x: auto;
		background: #0f0f0f;
		border-bottom: 1px solid #2a2a2a;
		scrollbar-width: none;
	}
	.bookmarks-bar::-webkit-scrollbar {
		display: none;
	}
	.bookmarks-label {
		flex-shrink: 0;
		color: #6f7680;
		font-size: 0.68em;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		margin-right: 6px;
	}
	.bookmark-item {
		display: inline-flex;
		align-items: center;
		gap: 0.4em;
		max-width: 150px;
		padding: 0.15em 0.4em;
		border-radius: 5px;
		color: #b8b8b8;
		cursor: pointer;
		font-size: 0.74em;
		white-space: nowrap;
		overflow: hidden;
		transition: background 0.1s ease;
	}
	.bookmark-item:hover {
		background: #232323;
		color: #fff;
	}
	.bookmark-icon {
		width: 14px;
		height: 14px;
		flex-shrink: 0;
		object-fit: contain;
	}
	.bookmark-icon-placeholder {
		width: 14px;
		height: 14px;
		flex-shrink: 0;
		border-radius: 3px;
		background: #2a2a2a;
	}
	.bookmark-name {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.bookmark-remove {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 14px;
		height: 14px;
		border-radius: 50%;
		flex-shrink: 0;
		opacity: 0;
	}
	.bookmark-item:hover .bookmark-remove {
		opacity: 1;
	}
	.bookmark-remove:hover {
		background: #4a4a4a;
	}
	.bookmark-remove .material-symbols-outlined {
		font-size: 11px !important;
	}
	.tab-panel {
		flex: 1;
		width: 100%;
		min-width: 0;
		min-height: 0;
		display: none;
	}
	.tab-panel.active {
		display: flex;
	}
	.requests-panel {
		flex-direction: column;
	}
	.browser-panel {
		flex-direction: column;
	}
	.playground-panel {
		width: 100%;
		min-width: 0;
		min-height: 0;
	}
	.settings-tab {
		width: 100%;
		min-width: 0;
		min-height: 0;
	}
	.perf-panel {
		width: 100%;
		min-width: 0;
		min-height: 0;
	}
	.personas-tab {
		width: 100%;
		min-width: 0;
		min-height: 0;
	}
	.network-tab {
		width: 100%;
		min-width: 0;
		min-height: 0;
	}
	.ghost-tab {
		width: 100%;
		min-width: 0;
		min-height: 0;
	}
`;
export default App;
