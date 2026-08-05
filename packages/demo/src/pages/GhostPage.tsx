// GhostPage.tsx — in-page "Ghost" inspector. Mirrors the companion Chrome
// extension (packages/ghost): shows whether the page-world debug bridge is
// live, translates proxy-prefixed URLs back to their clean forms, and keeps a
// live, translated view of the proxied request log.

import { css, type Component } from "dreamland/core";
import { requestsState, type RequestEntry } from "./RequestViewer";

type BridgeInfo = {
	present: boolean;
	version: string;
	currentUrl: string;
	hostname: string;
	error: string;
};

/** Recover the clean site URL from any rewrite form the watcher hands over. */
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
		const goto = u.searchParams.get("goto");
		if (goto) return goto;
		if (u.protocol === "http:" || u.protocol === "https:") return u.href;
	} catch {}
	return "";
}

/** Build the demo-proxied form of a clean URL. */
function proxyUrl(url: string): string {
	try {
		const u = new URL(url);
		if (u.protocol !== "http:" && u.protocol !== "https:") return url;
		return `${location.origin}/?goto=${encodeURIComponent(u.href)}`;
	} catch {
		return url;
	}
}

const GhostPage: Component<
	{},
	{},
	{
		bridge: BridgeInfo;
		translateInput: string;
		translateOut: string;
		filter: string;
		copied: string;
	}
> = function (cx) {
	this.bridge ??= {
		present: false,
		version: "",
		currentUrl: "",
		hostname: "",
		error: "",
	};
	this.translateInput ??= "";
	this.translateOut ??= "";
	this.filter ??= "";
	this.copied ??= "";

	const probeBridge = () => {
		try {
			const bridge = (window as any).__scramjetDebug;
			this.bridge = bridge
				? {
						present: true,
						version: bridge.version ?? "unknown",
						currentUrl: bridge.currentUrl ? bridge.currentUrl() : "",
						hostname: bridge.hostname ? bridge.hostname() : "",
						error: "",
					}
				: {
						present: false,
						version: "",
						currentUrl: "",
						hostname: "",
						error: "",
					};
		} catch (err) {
			this.bridge = {
				present: false,
				version: "",
				currentUrl: "",
				hostname: "",
				error: err instanceof Error ? err.message : String(err),
			};
		}
	};

	const doTranslate = () => {
		const input = this.translateInput.trim();
		if (!input) {
			this.translateOut = "";
			return;
		}
		const clean = cleanUrl(input);
		this.translateOut = clean
			? `${clean}\n\nproxied form:\n${proxyUrl(clean)}`
			: `Could not interpret as a proxied URL; proxied form:\n${proxyUrl(
					input
				)}`;
	};

	cx.mount = () => {
		probeBridge();
	};

	const isProxied = (r: RequestEntry): boolean =>
		r.url.includes("/goto=") ||
		r.url.includes("/~/sj/") ||
		r.url.includes("%3A%2F%2F");

	const translated = (r: RequestEntry): string => {
		const clean = cleanUrl(r.url);
		return clean && clean !== r.url ? clean : r.url;
	};

	const matching = (): RequestEntry[] =>
		requestsState.requests
			.slice()
			.reverse()
			.filter((r) => isProxied(r) || cleanUrl(r.url) !== r.url)
			.filter((r) =>
				this.filter
					? translated(r).toLowerCase().includes(this.filter.toLowerCase()) ||
						r.method.toLowerCase().includes(this.filter.toLowerCase())
					: true
			)
			.slice(0, 200);

	const copyClean = async (url: string) => {
		try {
			await navigator.clipboard.writeText(url);
			this.copied = url;
			setTimeout(() => {
				this.copied = "";
			}, 1200);
		} catch {}
	};

	return (
		<div>
			<div class="gh-header">
				<h2>Ghost Inspector</h2>
				<p>
					The page-world debug bridge, URL translation, and a translated
					view of the proxied request log. The companion Chrome extension
					(packages/ghost) adds a DevTools split-screen DOM + proxy-aware
					Network tab.
				</p>
			</div>

			<div class="imp-engine">
				<span
					class={
						this.bridge.present
							? "gh-bridge-badge active"
							: "gh-bridge-badge"
					}
				>
					{this.bridge.present
						? `bridge live ${this.bridge.version}`
						: "bridge not present"}
				</span>
				<button type="button" on:click={probeBridge}>
					Re-probe
				</button>
				<p class="imp-engine-note">
					{this.bridge.present
						? `The page can see __scramjetDebug: original hostname "${this.bridge.hostname}", page URL "${this.bridge.currentUrl}".`
						: "This window does not expose window.__scramjetDebug, so this page is not itself served through the rewrite client. The request log below still shows how proxied traffic translates."}
					{this.bridge.error ? ` (${this.bridge.error})` : ""}
				</p>
			</div>

			<div class="imp-section">
				<h3>URL translation</h3>
				<div class="fetch-row">
					<input
						type="text"
						class="fetch-url"
						value={use(this.translateInput)}
						spellcheck={false}
						placeholder="Paste a proxied URL: /~\/sj\/... or /?goto=..."
						on:input={(e: InputEvent) => {
							this.translateInput = (e.target as HTMLInputElement).value;
							doTranslate();
						}}
					/>
					<button type="button" class="primary" on:click={doTranslate}>
						Translate
					</button>
				</div>
				{use(this.translateOut).map((out) =>
					out ? <pre class="fetch-body">{out}</pre> : null
				)}
			</div>

			<div class="imp-section">
				<div class="gh-request-head">
					<h3>Proxied request log</h3>
					<div class="fetch-row gh-filter-row">
						<input
							type="text"
							class="gh-filter"
							value={use(this.filter)}
							spellcheck={false}
							placeholder="filter method or host…"
							on:input={(e: InputEvent) => {
								this.filter = (e.target as HTMLInputElement).value;
							}}
						/>
						<span class="gh-count-badge">
							{use(requestsState.requests).map((reqs) => {
								const ours = reqs.filter(
									(r) => isProxied(r) || cleanUrl(r.url) !== r.url
								);
								return `${ours.length} proxied`;
							})}
						</span>
					</div>
				</div>
				{use(requestsState.requests).map(() => {
					const rows = matching();
					return rows.length ? (
						<div class="gh-request-list">
							{rows.map((r) => {
								const clean = translated(r);
								return (
									<div class="gh-request-row" key={r.id}>
										<span class="gh-method">{r.method}</span>
										<span
											class="gh-clean"
											title={`${clean}\n\nraw:\n${r.url}`}
										>
											{clean}
										</span>
										<span
											class={
												r.status !== undefined && r.status >= 400
													? "gh-status err"
													: "gh-status"
											}
										>
											{r.status ?? ""}
										</span>
										<button
											type="button"
											class="gh-copy"
											title="Copy clean URL"
											on:click={() => copyClean(clean)}
										>
											{use(this.copied).map((c) => (c === clean ? "copied" : "copy"))}
										</button>
									</div>
								);
							})}
						</div>
					) : (
						<p class="imp-engine-note">
							No proxied requests captured yet. Open a page in the Browser
							tab and its fetches will appear here translated.
						</p>
					);
				})}
			</div>
		</div>
	);
};

GhostPage.style = css`
	:scope {
		display: block;
		flex: 1;
		min-width: 0;
		min-height: 0;
		padding: 16px;
		background: #0f0f0f;
		color: #e5e7eb;
		overflow: auto;
		font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
		box-sizing: border-box;
	}

	.gh-header {
		margin-bottom: 14px;
		padding-bottom: 10px;
		border-bottom: 1px solid #222;
	}

	.gh-header h2 {
		margin: 0 0 6px;
		font-size: 1rem;
		font-weight: 600;
	}

	.gh-header p {
		margin: 0;
		color: #a8a8a8;
		line-height: 1.45;
		font-size: 0.84rem;
	}

	.imp-engine {
		border: 1px solid #2a2a2a;
		background: #121212;
		padding: 12px;
		margin-bottom: 14px;
		display: flex;
		align-items: baseline;
		gap: 10px;
		flex-wrap: wrap;
	}

	.gh-bridge-badge {
		font-family: ui-monospace, Consolas, monospace;
		font-size: 0.78rem;
		padding: 2px 8px;
		border: 1px solid #3a3a3a;
		background: #181818;
		color: #8f8f8f;
	}

	.gh-bridge-badge.active {
		color: #6fce8f;
		border-color: #3d6b56;
	}

	.imp-engine-note {
		width: 100%;
		margin: 0;
		color: #8f8f8f;
		font-size: 0.76rem;
		line-height: 1.5;
	}

	.imp-section {
		margin-top: 16px;
		padding-top: 12px;
		border-top: 1px solid #222;
	}

	.imp-section h3 {
		margin: 0 0 10px;
		font-size: 0.92rem;
		font-weight: 600;
	}

	.fetch-row {
		display: flex;
		gap: 8px;
		flex-wrap: wrap;
		margin-bottom: 10px;
	}

	.fetch-url {
		flex: 1;
		min-width: 220px;
	}

	.gh-request-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		flex-wrap: wrap;
	}

	.gh-filter-row {
		margin-bottom: 0;
		align-items: center;
	}

	.gh-filter {
		min-width: 240px;
	}

	.gh-count-badge {
		color: #6f7680;
		font-size: 0.76rem;
	}

	.gh-request-list {
		border: 1px solid #2a2a2a;
		background: #121212;
		max-height: 420px;
		overflow: auto;
	}

	.gh-request-row {
		display: flex;
		gap: 8px;
		padding: 4px 8px;
		border-bottom: 1px solid #1f1f1f;
		align-items: baseline;
	}

	.gh-request-row:last-child {
		border-bottom: none;
	}

	.gh-method {
		color: #cdb4db;
		min-width: 48px;
		font-weight: 600;
		font-size: 0.76rem;
	}

	.gh-clean {
		flex: 1;
		color: #e5e7eb;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: 0.76rem;
	}

	.gh-status {
		color: #6fce8f;
		min-width: 30px;
		font-size: 0.76rem;
	}

	.gh-status.err {
		color: #e08a8a;
	}

	.gh-copy {
		border: none;
		background: transparent;
		color: #6f7680;
		font-size: 0.68rem;
		cursor: pointer;
		padding: 0 2px;
	}

	.gh-copy:hover {
		color: #7aa2f7;
		background: transparent;
	}

	.fetch-body {
		background: #0a0a0a;
		border: 1px solid #1c1c1c;
		padding: 8px;
		margin: 0;
		font-family: ui-monospace, Consolas, monospace;
		font-size: 0.72rem;
		color: #a8b8c8;
		white-space: pre-wrap;
		word-break: break-word;
		max-height: 180px;
		overflow: auto;
	}

	input {
		border: 1px solid #2a2a2a;
		border-radius: 0;
		background: #181818;
		color: #e5e7eb;
		font: inherit;
		font-size: 0.82rem;
		padding: 0.45em 0.6em;
		box-sizing: border-box;
	}

	button {
		border: 1px solid #2a2a2a;
		border-radius: 0;
		background: #181818;
		color: #e5e7eb;
		font: inherit;
		font-size: 0.8rem;
		padding: 0.45em 0.8em;
		cursor: pointer;
	}

	button.primary {
		background: #2b4a3d;
		border-color: #3d6b56;
		color: #e8f5ee;
	}
`;

export default GhostPage;