import { css, type Component } from "dreamland/core";
import { controller, getTransport } from "..";
import { flagStore } from "../components/FlagEditor";
import {
	AVAILABLE_TRANSPORTS,
	type AvailableTransports,
	demoSettingsDefaults,
	demoSettingsStore,
	normalizeHomeUrl,
	normalizeMaxRequests,
	normalizeTransport,
	normalizeWispUrl,
	aiSettingsStore,
} from "../store";
import {
	envDefaultModel,
	envGroqKeys,
	envOpenRouterKey,
	maskKey,
	subscribeAILog,
	testAllConfiguredKeys,
	type AILogEntry,
} from "../ai";

const EXPORT_APP = "scramjet-demo-settings";
const EXPORT_VERSION = 1;

function buildExportState() {
	return {
		app: EXPORT_APP,
		version: EXPORT_VERSION,
		settings: {
			transport: demoSettingsStore.transport,
			wispUrl: demoSettingsStore.wispUrl,
			homeUrl: demoSettingsStore.homeUrl,
			maxRequests: demoSettingsStore.maxRequests,
			history: demoSettingsStore.history,
		},
		flags: Object.fromEntries(
			Object.keys(flagStore).map((key) => [
				key,
				flagStore[key as keyof typeof flagStore],
			])
		),
		cookies: JSON.parse(controller.cookieJar.dump()) as Record<string, unknown>,
	};
}

const SettingsView: Component<
	{},
	{
		wispUrlInput: string;
		transportInput: AvailableTransports;
		homeUrlInput: string;
		maxRequestsInput: string;
		status: string;
		error: string;
		aiLog: AILogEntry[];
		testingKeys: boolean;
	},
	{}
> = function () {
	this.wispUrlInput ??= demoSettingsStore.wispUrl;
	this.transportInput ??= demoSettingsStore.transport;
	this.homeUrlInput ??= demoSettingsStore.homeUrl;
	this.maxRequestsInput ??= String(demoSettingsStore.maxRequests);
	this.status ??= "";
	this.error ??= "";
	this.aiLog ??= [];
	this.testingKeys ??= false;

	subscribeAILog((log) => {
		this.aiLog = log;
	});

	const syncInputsFromStore = () => {
		this.wispUrlInput = demoSettingsStore.wispUrl;
		this.transportInput = demoSettingsStore.transport;
		this.homeUrlInput = demoSettingsStore.homeUrl;
		this.maxRequestsInput = String(demoSettingsStore.maxRequests);
	};

	const applySettings = async () => {
		this.error = "";
		this.status = "Applying settings...";

		try {
			const nextWispUrl = normalizeWispUrl(this.wispUrlInput);
			const nextTransport = normalizeTransport(this.transportInput);
			const nextHomeUrl = normalizeHomeUrl(this.homeUrlInput);
			const nextMaxRequests = normalizeMaxRequests(this.maxRequestsInput);
			const wispChanged = nextWispUrl !== demoSettingsStore.wispUrl;
			const transportChanged = nextTransport !== demoSettingsStore.transport;

			demoSettingsStore.wispUrl = nextWispUrl;
			demoSettingsStore.transport = nextTransport;
			demoSettingsStore.homeUrl = nextHomeUrl;
			demoSettingsStore.maxRequests = nextMaxRequests;

			this.wispUrlInput = nextWispUrl;
			this.transportInput = nextTransport;
			this.homeUrlInput = nextHomeUrl;
			this.maxRequestsInput = String(nextMaxRequests);

			if (wispChanged || transportChanged) {
				controller.setTransport(getTransport());
			}
			this.status =
				wispChanged || transportChanged
					? "Settings saved. Transport updated for new requests."
					: "Settings saved.";
		} catch (error) {
			this.status = "";
			this.error =
				error instanceof Error ? error.message : "Failed to apply settings.";
		}
	};

	const resetDefaults = async () => {
		this.error = "";
		this.status = "Resetting settings...";
		this.wispUrlInput = demoSettingsDefaults.wispUrl;
		this.transportInput = demoSettingsDefaults.transport;
		this.homeUrlInput = demoSettingsDefaults.homeUrl;
		this.maxRequestsInput = String(demoSettingsDefaults.maxRequests);
		await applySettings();
	};

	const exportState = () => {
		this.error = "";
		try {
			const blob = new Blob([JSON.stringify(buildExportState(), null, 2)], {
				type: "application/json",
			});
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = `scramjet-demo-${new Date().toISOString().slice(0, 10)}.json`;
			link.click();
			URL.revokeObjectURL(url);
			this.status = "Exported settings, flags, and cookie jar.";
		} catch (error) {
			this.status = "";
			this.error =
				error instanceof Error ? error.message : "Failed to export settings.";
		}
	};

	const importState = async (file: File) => {
		this.error = "";
		this.status = "Importing settings...";
		try {
			const parsed: unknown = JSON.parse(await file.text());
			if (
				typeof parsed !== "object" ||
				parsed === null ||
				(parsed as Record<string, unknown>).app !== EXPORT_APP ||
				(parsed as Record<string, unknown>).version !== EXPORT_VERSION
			) {
				throw new Error("Not a scramjet demo settings file.");
			}
			const data = parsed as {
				settings?: Record<string, unknown>;
				flags?: Record<string, unknown>;
				cookies?: Record<string, unknown>;
			};

			const settings = data.settings ?? {};
			if (typeof settings.transport === "string") {
				demoSettingsStore.transport = normalizeTransport(settings.transport);
			}
			if (typeof settings.wispUrl === "string") {
				demoSettingsStore.wispUrl = normalizeWispUrl(settings.wispUrl);
			}
			if (typeof settings.homeUrl === "string") {
				demoSettingsStore.homeUrl = normalizeHomeUrl(settings.homeUrl);
			}
			if (
				typeof settings.maxRequests === "string" ||
				typeof settings.maxRequests === "number"
			) {
				demoSettingsStore.maxRequests = normalizeMaxRequests(
					settings.maxRequests
				);
			}
			if (Array.isArray(settings.history)) {
				demoSettingsStore.history = settings.history
					.filter((entry): entry is string => typeof entry === "string")
					.slice(-100);
			}

			if (data.flags && typeof data.flags === "object") {
				const flags: Record<string, boolean> = {};
				for (const [key, value] of Object.entries(data.flags)) {
					if (key in flagStore && typeof value === "boolean") {
						flags[key] = value;
					}
				}
				Object.assign(flagStore, flags);
				Object.assign(controller.scramjetConfig.flags, flagStore);
			}

			if (data.cookies && typeof data.cookies === "object") {
				controller.cookieJar.clear();
				controller.cookieJar.load(JSON.stringify(data.cookies));
				await controller.persistCookies();
			}

			syncInputsFromStore();
			this.status = "Settings imported and applied.";
		} catch (error) {
			this.status = "";
			this.error =
				error instanceof Error ? error.message : "Failed to import settings.";
		}
	};

	return (
		<div class="settings-panel">
			<div class="settings-header">
				<h2>Demo Settings</h2>
				<p>
					Update runtime settings without rebuilding the demo. Wisp changes
					apply to future requests only.
				</p>
			</div>

			<label class="field">
				<span class="label">Wisp server</span>
				<input
					type="text"
					value={use(this.wispUrlInput)}
					spellcheck={false}
					on:input={(e: InputEvent) => {
						this.wispUrlInput = (e.target as HTMLInputElement).value;
					}}
				/>
				<span class="hint">
					{`Example: ws://${globalThis.location?.hostname ?? "localhost"}:4142/`}
				</span>
			</label>

			<label class="field">
				<span class="label">Transport</span>
				<select
					value={use(this.transportInput)}
					on:change={(e: Event) => {
						this.transportInput = (e.target as HTMLSelectElement)
							.value as AvailableTransports;
					}}
				>
					{AVAILABLE_TRANSPORTS.map((option) => (
						<option value={option.value}>{option.label}</option>
					))}
				</select>
				<span class="hint">
					Transport client used to dispatch outbound requests over Wisp.
				</span>
			</label>

			<label class="field">
				<span class="label">Home page URL</span>
				<input
					type="text"
					value={use(this.homeUrlInput)}
					spellcheck={false}
					on:input={(e: InputEvent) => {
						this.homeUrlInput = (e.target as HTMLInputElement).value;
					}}
				/>
				<span class="hint">
					Used as the default browser URL and can be pushed into the omnibox.
				</span>
			</label>

			<label class="field">
				<span class="label">Request log limit</span>
				<input
					type="number"
					min="10"
					max="5000"
					step="10"
					value={use(this.maxRequestsInput)}
					on:input={(e: InputEvent) => {
						this.maxRequestsInput = (e.target as HTMLInputElement).value;
					}}
				/>
				<span class="hint">
					Maximum number of captured requests kept in memory.
				</span>
			</label>

			<div class="actions">
				<button type="button" class="primary" on:click={applySettings}>
					Apply Settings
				</button>
				<button type="button" on:click={resetDefaults}>
					Reset Defaults
				</button>
				<button
					type="button"
					on:click={() => {
						syncInputsFromStore();
						this.error = "";
						this.status = "Inputs reverted to saved settings.";
					}}
				>
					Revert Inputs
				</button>
			</div>

			<div class="settings-header import-header">
				<h2>AI / LLM (optional)</h2>
				<p>
					Self-heal broken scripts by sending error context to an LLM. The
					master switch below is <strong>OFF by default</strong> — nothing
					leaves this device until you enable it. Keys entered here are
					stored only in your browser's localStorage and used directly
					against the provider's API.
				</p>
			</div>

			<label class="field">
				<span class="label">Enable AI features (default: off)</span>
				<input
					type="checkbox"
					checked={use(aiSettingsStore.enabled)}
					style="width:auto"
					on:change={(e: Event) => {
						aiSettingsStore.enabled = (e.target as HTMLInputElement).checked;
					}}
				/>
				<span class="hint">
					When off (default), site errors are never sent to any LLM.
				</span>
			</label>

			{use(aiSettingsStore.enabled).map((enabled) =>
				enabled ? (
					<div>
						<label class="field">
							<span class="label">Provider</span>
							<select
								value={use(aiSettingsStore.provider)}
								on:change={(e: Event) => {
									aiSettingsStore.provider = (e.target as HTMLSelectElement)
										.value as "groq" | "openrouter";
								}}
							>
								<option value="groq">Groq (fast, free tier)</option>
								<option value="openrouter">OpenRouter (any model)</option>
							</select>
						</label>

						<label class="field">
							<span class="label">Model</span>
							<input
								type="text"
								value={use(aiSettingsStore.model)}
								spellcheck={false}
								placeholder={use(
									envDefaultModel() ||
										(aiSettingsStore.provider === "groq"
											? "llama-3.3-70b-versatile"
											: "meta-llama/llama-3.3-70b-instruct")
								).map((m) => `(default) ${m}`)}
								on:input={(e: InputEvent) => {
									aiSettingsStore.model = (
										e.target as HTMLInputElement
									).value.trim();
								}}
							/>
							<span class="hint">
								Leave empty to use the provider default.
							</span>
						</label>

						<label class="field">
							<span class="label">
								{use(aiSettingsStore.provider).map((p) =>
									p === "groq" ? "Groq API key (primary)" : "OpenRouter API key"
								)}
							</span>
							<input
								type="password"
								value={use(aiSettingsStore.apiKey)}
								spellcheck={false}
								placeholder="sk-… — stored in your browser, no .env needed"
								on:input={(e: InputEvent) => {
									aiSettingsStore.apiKey = (
										e.target as HTMLInputElement
									).value.trim();
								}}
							/>
							<span class="hint">
								{use(envGroqKeys()).map((keys) =>
									keys.length
										? `${keys.length} Groq key(s) loaded from .env + ` +
											(envOpenRouterKey() ? "an OpenRouter key." : "no OpenRouter key.")
										: envOpenRouterKey()
											? "OpenRouter key loaded from .env."
											: "No keys in .env — enter keys here instead; they're saved in your browser only."
								)}
							</span>
						</label>

						<label class="field">
							<span class="label">Heal broken scripts</span>
							<input
								type="checkbox"
								checked={use(aiSettingsStore.healErrors)}
								style="width:auto"
								on:change={(e: Event) => {
									aiSettingsStore.healErrors = (
										e.target as HTMLInputElement
									).checked;
								}
								}
							/>
							<span class="hint">
								Ask the LLM to rewrite failing scripts and re-inject them.
							</span>
						</label>

						<label class="field">
							<span class="label">Send site code to the LLM</span>
							<input
								type="checkbox"
								checked={use(aiSettingsStore.sendSiteCode)}
								style="width:auto"
								on:change={(e: Event) => {
									aiSettingsStore.sendSiteCode = (
										e.target as HTMLInputElement
									).checked;
								}
								}
							/>
							<span class="hint">
								Include the failing script's source in the prompt. Sending
								a site's JavaScript to a third-party API is a privacy
								consideration — off sends only error metadata.
							</span>
						</label>

						<label class="field">
							<span class="label">Extra keys (rotation)</span>
							<input
								type="password"
								value={use(aiSettingsStore.extraKeys).map((keys) =>
									keys.join(",")
								)}
								spellcheck={false}
								placeholder="key2,key3,..."
								on:input={(e: InputEvent) => {
									aiSettingsStore.extraKeys = (
										e.target as HTMLInputElement
									)
										.value.split(",")
										.map((k) => k.trim())
										.filter((k) => k.length > 0);
								}
								}
							/>
							<span class="hint">
								Comma-separated fallback keys. When a key gets rate-limited
								(429) or rejected (401/403), the demo automatically tries the
								next one.
							</span>
						</label>

						<div class="ai-console">
							<div class="ai-console-header">
								<span class="ai-console-title">
									AI console — key status & live request log
								</span>
								<span class="ai-console-actions">
									<button
										type="button"
										class="ai-test-btn"
										disabled={use(this.testingKeys)}
										on:click={async () => {
											this.testingKeys = true;
											await testAllConfiguredKeys(aiSettingsStore);
											this.testingKeys = false;
										}}
									>
										{use(this.testingKeys).map((testing) =>
											testing ? "Testing…" : "Test API keys"
										)}
									</button>
									<button
										type="button"
										class="ai-clear-btn"
										on:click={() => {
											this.aiLog = [];
										}}
									>
										Clear log
									</button>
								</span>
							</div>
							<div class="ai-console-keyline">
								{use(
									envGroqKeys(),
									aiSettingsStore.apiKey,
									aiSettingsStore.extraKeys,
									aiSettingsStore.provider
								).map(([envKeys, primary, extra, provider]) => {
									const total =
										(primary.trim() ? 1 : 0) +
										extra.length +
										(provider === "openrouter"
											? envOpenRouterKey()
												? 1
												: 0
											: envKeys.length);
									return (
										<span>
											{total} key(s) configured for{" "}
											{provider === "groq" ? "Groq" : "OpenRouter"}:{" "}
											{provider === "groq"
												? [
														primary.trim()
															? maskKey(primary)
															: null,
														...extra.map(maskKey),
														...envKeys.map(maskKey),
													]
														.filter(Boolean)
														.join(", ") || "none"
												: envOpenRouterKey()
													? maskKey(envOpenRouterKey())
													: primary.trim()
														? maskKey(primary)
														: "none"}
										</span>
									);
								})}
							</div>
							<div class="ai-console-log">
								{use(this.aiLog).mapEach((entry) => (
									<div
										class={`ai-log-line ${entry.type}`}
										title={new Date(entry.time).toLocaleTimeString()}
									>
										<span class="ai-log-time">
											{new Date(entry.time).toLocaleTimeString()}
										</span>
										{entry.keyHint ? (
											<span class="ai-log-key">{entry.keyHint}</span>
										) : null}
										<span class="ai-log-text">{entry.text}</span>
									</div>
								))}
								{use(this.aiLog).map((log) =>
									log.length === 0 ? (
										<div class="ai-log-empty">
											No activity yet — toggle AI on and browse a site with
											broken scripts, or hit "Test API keys" to check your
											keys.
										</div>
									) : null
								)}
							</div>
						</div>
					</div>
				) : null
			)}

			<div class="settings-header import-header">
				<h2>Import / Export</h2>
				<p>
					Export settings, flags, and the cookie jar as JSON for
					reproducible debugging, or restore them from a previous export.
				</p>
			</div>

			<div class="actions">
				<button type="button" class="primary" on:click={exportState}>
					Export JSON
				</button>
				<button
					type="button"
					on:click={() => {
						const input = document.getElementById(
							"settings-import-file"
						) as HTMLInputElement | null;
						input?.click();
					}}
				>
					Import JSON
				</button>
				<input
					id="settings-import-file"
					type="file"
					accept="application/json,.json"
					style="display:none"
					on:change={async (e: Event) => {
						const input = e.target as HTMLInputElement;
						const file = input.files?.[0];
						if (file) {
							await importState(file);
						}
						input.value = "";
					}}
				/>
			</div>

			{use(this.error).map((error) =>
				error ? <div class="message error">{error}</div> : null
			)}
			{use(this.status).map((status) =>
				status ? <div class="message status">{status}</div> : null
			)}
		</div>
	);
};

SettingsView.style = css`
	:scope {
		display: block;
		flex: 1;
		min-width: 0;
		min-height: 0;
		padding: 16px;
		background: #0f0f0f;
		color: #e5e7eb;
		overflow: auto;
		font-family:
			system-ui,
			-apple-system,
			"Segoe UI",
			sans-serif;
		box-sizing: border-box;
	}

	.settings-header {
		margin-bottom: 16px;
		padding-bottom: 12px;
		border-bottom: 1px solid #222;
	}

	.settings-header h2 {
		margin: 0 0 6px;
		font-size: 1rem;
		font-weight: 600;
	}

	.settings-header p {
		margin: 0;
		color: #a8a8a8;
		line-height: 1.45;
		font-size: 0.84rem;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 6px;
		margin-bottom: 14px;
		max-width: 720px;
	}

	.label {
		font-size: 0.84rem;
		font-weight: 600;
		color: #e5e7eb;
	}

	input,
	select {
		width: 100%;
		padding: 0.55em 0.65em;
		border: 1px solid #2a2a2a;
		border-radius: 0;
		background: #111;
		color: #e5e7eb;
		font: inherit;
		font-size: 0.88rem;
		outline: none;
		box-sizing: border-box;
	}

	input:focus,
	select:focus {
		border-color: #4a4a4a;
	}

	select {
		appearance: none;
		-webkit-appearance: none;
		-moz-appearance: none;
		background-image:
			linear-gradient(45deg, transparent 50%, #8f8f8f 50%),
			linear-gradient(135deg, #8f8f8f 50%, transparent 50%);
		background-position:
			calc(100% - 14px) 50%,
			calc(100% - 9px) 50%;
		background-size:
			5px 5px,
			5px 5px;
		background-repeat: no-repeat;
		padding-right: 28px;
		cursor: pointer;
	}

	.hint {
		color: #8f8f8f;
		font-size: 0.78rem;
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin-top: 18px;
	}

	button {
		border: 1px solid #2a2a2a;
		border-radius: 0;
		background: #1a1a1a;
		color: #e5e7eb;
		padding: 0.45em 0.8em;
		cursor: pointer;
		font: inherit;
		font-size: 0.82rem;
		line-height: 1.2;
		min-height: 28px;
	}

	button:hover {
		background: #222;
	}

	button.primary {
		border-color: #4a4a4a;
		background: #1f1f1f;
	}

	button.primary:hover {
		background: #262626;
	}

	.message {
		margin-top: 12px;
		padding: 0.65em 0.8em;
		border: 1px solid #2a2a2a;
		background: #111;
		font-size: 0.82rem;
		max-width: 720px;
	}

	.message.error {
		border-color: #5a2a2a;
		color: #e7b0b0;
	}

	.message.status {
		color: #b8c2cc;
	}

	.ai-console {
		margin: 4px 0 18px;
		max-width: 720px;
		border: 1px solid #2a2a2a;
		background: #0c0c0c;
	}

	.ai-console-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 0.5em 0.65em;
		border-bottom: 1px solid #2a2a2a;
		background: #121212;
	}

	.ai-console-title {
		font-size: 0.82rem;
		font-weight: 600;
		color: #d6d9de;
	}

	.ai-console-actions {
		display: flex;
		gap: 6px;
	}

	.ai-console-actions button {
		padding: 0.3em 0.6em;
		min-height: 24px;
		font-size: 0.75rem;
	}

	.ai-test-btn {
		border-color: #3a5a3a !important;
		background: #142414 !important;
		color: #9fd39f !important;
	}

	.ai-test-btn:hover:not([disabled]) {
		background: #1c341c !important;
	}

	.ai-test-btn[disabled] {
		opacity: 0.6;
		cursor: wait;
	}

	.ai-console-keyline {
		padding: 0.45em 0.65em;
		border-bottom: 1px solid #1f1f1f;
		color: #8f8f8f;
		font-size: 0.76rem;
		word-break: break-all;
	}

	.ai-console-log {
		max-height: 300px;
		overflow-y: auto;
		padding: 0.4em 0;
		font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
		font-size: 0.74rem;
		line-height: 1.55;
	}

	.ai-log-line {
		display: flex;
		gap: 0.6em;
		padding: 0.1em 0.65em;
		align-items: baseline;
	}

	.ai-log-line.ok {
		color: #7fce7f;
	}

	.ai-log-line.error {
		color: #e78f8f;
	}

	.ai-log-line.request {
		color: #7aa2f7;
	}

	.ai-log-line.response {
		color: #6fd3d3;
	}

	.ai-log-line.info {
		color: #a8a8a8;
	}

	.ai-log-time {
		flex-shrink: 0;
		color: #6f7680;
	}

	.ai-log-key {
		flex-shrink: 0;
		color: #cdb4db;
		background: #1a1a1a;
		padding: 0 0.35em;
		border-radius: 2px;
	}

	.ai-log-text {
		word-break: break-word;
		white-space: pre-wrap;
	}

	.ai-log-empty {
		padding: 0.6em 0.65em;
		color: #6f7680;
	}
`;
export default SettingsView;
