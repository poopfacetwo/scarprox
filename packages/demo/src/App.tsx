// App.tsx

import { css, type Component } from "dreamland/core";
import FlagEditor from "./components/FlagEditor";
import BrowserView from "./pages/BrowserView";
import RequestViewer from "./pages/RequestViewer";
import PlaygroundView from "./pages/Playground";
import SettingsView from "./pages/SettingsPage";
import PerformanceView from "./pages/PerformanceView";
import { Omnibox, browserState, closeTab, newTab, openBrowserTab } from "./pages/BrowserView";
import { requestsState } from "./pages/RequestViewer";

const App: Component<
	{},
	{},
	{
		activeTab: "browser" | "requests" | "playground" | "settings" | "perf";
	}
> = function (cx) {
	this.activeTab ??= "browser";

	cx.mount = () => {
		addEventListener("keydown", (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey)) return;
			const key = e.key.toLowerCase();
			if (key === "l") {
				e.preventDefault();
				const el = document.getElementById("search") as HTMLInputElement | null;
				el?.focus();
				el?.select();
			} else if (key === "t") {
				e.preventDefault();
				newTab();
			} else if (key === "w") {
				e.preventDefault();
				closeTab(
					browserState.activeTabId ??
						browserState.tabs[0]?.id ??
						""
				);
			}
		});
		addEventListener("scramjet:show-browser", () => {
			this.activeTab = "browser";
		});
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
						on:click={() => newTab()}
						title="New tab (Ctrl+T)"
					>
						<span class="material-symbols-outlined">add</span>
					</button>
				</div>
				<div class="top-actions">
					<FlagEditor inline={true} />
				</div>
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
		align-items: center;
		gap: 2px;
		padding: 2px 4px 0;
		overflow-x: auto;
		margin-left: auto;
		flex-shrink: 0;
	}
	.browser-tabs .tab-item {
		display: inline-flex;
		align-items: center;
		gap: 0.35em;
		max-width: 160px;
		min-width: 70px;
		padding: 0.2em 0.35em;
		border: 1px solid transparent;
		border-radius: 4px 4px 0 0;
		background: transparent;
		color: #a8a8a8;
		cursor: pointer;
		font-size: 0.78em;
		line-height: 1.2;
		white-space: nowrap;
		overflow: hidden;
	}
	.browser-tabs .tab-item:hover {
		background: #161616;
	}
	.browser-tabs .tab-item.active {
		background: #1f1f1f;
		color: #fff;
		border-color: #2a2a2a;
	}
	.browser-tabs .tab-favicon {
		width: 14px;
		height: 14px;
		flex-shrink: 0;
		object-fit: contain;
	}
	.browser-tabs .tab-favicon-placeholder {
		width: 14px;
		height: 14px;
		flex-shrink: 0;
		border-radius: 3px;
		background: #2a2a2a;
	}
	.browser-tabs .tab-title {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.browser-tabs .tab-close {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 14px;
		height: 14px;
		border-radius: 3px;
		margin-left: auto;
		flex-shrink: 0;
	}
	.browser-tabs .tab-close:hover {
		background: #3a3a3a;
	}
	.browser-tabs .tab-close .material-symbols-outlined {
		font-size: 12px !important;
	}
	.browser-tabs .tab-new {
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
	.browser-tabs .tab-new:hover {
		background: #1f1f1f;
		color: #d0d0d0;
	}
	.browser-tabs .tab-new .material-symbols-outlined {
		font-size: 14px !important;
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
`;
export default App;
