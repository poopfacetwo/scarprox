// ImpersonateView.tsx — "Network Boss" panel for the TLS impersonation +
// HTTP/3 / WebTransport endpoints exposed by the bootstrap server.

import { css, type Component } from "dreamland/core";

type ProfileInfo = {
	name: string;
	label: string;
	version: string;
	alpn: string[];
	expectedJa3: string;
	expectedJa4: string;
	cipherCount: number;
};

type ProfilesPayload = {
	ok: boolean;
	engine: string;
	curlBinary: string | null;
	curlVersion: string | null;
	note: string;
	profiles: ProfileInfo[];
};

type SelfTestResult = {
	ok: boolean;
	profile: string;
	engine: string;
	match: boolean;
	ms: number;
	expectedJa3: string;
	measuredJa3: string;
	expectedJa4: string;
	measuredJa4: string;
	diffs: string[];
	ciphers: string[];
	engineNote: string;
};

type FetchResult = {
	ok: boolean;
	status: number;
	statusText: string;
	engine: string;
	httpVersion: string;
	elapsedMs: number;
	headers: Record<string, string>;
	body: string;
	error?: string;
};

type Http3Manifest = {
	http3: {
		advertised: boolean;
		altSvc: string | null;
		nativeServerQuic: boolean;
	};
	webTransport: {
		gatewayPath: string;
		supported: string;
	};
	note: string;
};

const shortJa3 = (ja3: string) =>
	ja3.length > 48 ? `${ja3.slice(0, 48)}…` : ja3;

const ImpersonateView: Component<
	{},
	{},
	{
		loaded: boolean;
		loadError: string;
		engine: string;
		note: string;
		curlInfo: string;
		profiles: ProfileInfo[];
		testing: string;
		testResults: Record<string, SelfTestResult>;
		fetchUrl: string;
		fetchProfile: string;
		fetchMethod: string;
		fetchBody: string;
		fetching: boolean;
		fetchResult: FetchResult | null;
		h3: Http3Manifest | null;
		h3Toggling: boolean;
		wtPathInput: string;
	}
> = function (cx) {
	this.loaded ??= false;
	this.loadError ??= "";
	this.engine ??= "";
	this.note ??= "";
	this.curlInfo ??= "";
	this.profiles ??= [];
	this.testing ??= "";
	this.testResults ??= {};
	this.fetchUrl ??= "https://example.com";
	this.fetchProfile ??= "chrome";
	this.fetchMethod ??= "GET";
	this.fetchBody ??= "";
	this.fetching ??= false;
	this.fetchResult ??= null;
	this.h3 ??= null;
	this.h3Toggling ??= false;
	this.wtPathInput ??= "/wt/";

	const loadProfiles = async () => {
		try {
			const res = await fetch("/impersonate/profiles");
			if (!res.ok) {
				throw new Error(`Bootstrap API returned HTTP ${res.status}.`);
			}
			const text = await res.text();
			let data: ProfilesPayload;
			try {
				data = JSON.parse(text) as ProfilesPayload;
			} catch {
				throw new Error(
					"Bootstrap API did not return JSON — is the impersonate server reachable from this origin?"
				);
			}
			if (!data.ok) throw new Error(data.note || "Profiles request failed");
			this.engine = data.engine;
			this.note = data.note;
			this.curlInfo = data.curlBinary
				? `curl-impersonate ${data.curlVersion ?? ""} (${data.curlBinary})`
				: "not installed";
			this.profiles = data.profiles;
			this.loaded = true;
		} catch (err) {
			this.loadError =
				err instanceof Error ? err.message : String(err ?? "unknown error");
		}
	};

	const loadHttp3 = async () => {
		try {
			const res = await fetch("/.well-known/scramjet-http3.json");
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as Http3Manifest;
			this.h3 = data;
		} catch {
			this.h3 = null;
		}
	};

	const updateH3 = async (altSvc?: string | null, wtPath?: string) => {
		this.h3Toggling = true;
		try {
			const res = await fetch("/impersonate/h3", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ altSvc, wtPath }),
			});
			const data = (await res.json()) as Http3Manifest & { ok: boolean };
			if (!data.ok) throw new Error((data as any).error || "h3 toggle failed");
			await loadHttp3();
		} catch (err) {
			this.loadError =
				err instanceof Error ? err.message : String(err ?? "unknown error");
		}
		this.h3Toggling = false;
	};

	cx.mount = () => {
		void loadProfiles();
		void loadHttp3();
	};

	const runSelfTest = async (name: string) => {
		this.testing = name;
		try {
			const res = await fetch(`/impersonate/test?profile=${name}`);
			const data = (await res.json()) as SelfTestResult;
			if (!data.ok) {
				throw new Error(data.engineNote || "Self-test failed");
			}
			this.testResults[name] = data;
		} catch (err) {
			this.testResults[name] = {
				ok: false,
				profile: name,
				engine: "error",
				match: false,
				ms: 0,
				expectedJa3: "",
				measuredJa3: "",
				expectedJa4: "",
				measuredJa4: "",
				diffs: [],
				ciphers: [],
				engineNote:
					err instanceof Error ? err.message : String(err ?? "unknown error"),
			};
		}
		this.testing = "";
	};

	const doFetch = async () => {
		this.fetching = true;
		this.fetchResult = null;
		try {
			const res = await fetch("/impersonate/fetch", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					url: this.fetchUrl,
					profile: this.fetchProfile,
					method: this.fetchMethod,
					body: this.fetchBody || null,
				}),
			});
			this.fetchResult = (await res.json()) as FetchResult;
		} catch (err) {
			this.fetchResult = {
				ok: false,
				status: 0,
				statusText: "",
				engine: "",
				httpVersion: "",
				elapsedMs: 0,
				headers: {},
				body: "",
				error:
					err instanceof Error ? err.message : String(err ?? "unknown error"),
			};
		}
		this.fetching = false;
	};

	return (
		<div>
			<div class="imp-header">
				<h2>Network Boss</h2>
				<p>
					TLS fingerprint impersonation, HTTP/3 and WebTransport status. The
					bootstrap server answers these endpoints; the proxy itself still
					uses a plain Wisp/Epoxy TCP tunnel — fingerprinting matters on the
					upstream leg.
				</p>
			</div>

			{use(this.loadError).map((e) =>
				e ? <div class="message error">{e}</div> : null
			)}

			{use(this.loaded).map((loaded) =>
				loaded ? (
					<div class="imp-engine">
						<span class="imp-engine-badge">{use(this.engine)}</span>
						<span class="imp-engine-curl">
							curl-impersonate: {use(this.curlInfo)}
						</span>
						<p class="imp-engine-note">{use(this.note)}</p>
					</div>
				) : null
			)}

			<div class="imp-section">
				<h3>Profiles</h3>
				<div class="profile-grid">
					{use(this.profiles).mapEach((p) => (
						<div class="profile-card">
							<div class="profile-head">
								<span class="profile-name">{p.label}</span>
								<span class="profile-version">{p.version}</span>
							</div>
							<div class="profile-meta">
								<span>alpn: {p.alpn.join(" / ")}</span>
								<span>ciphers: {p.cipherCount}</span>
							</div>
							<div class="profile-ja3">
								<span class="mono" title={p.expectedJa3}>
									{shortJa3(p.expectedJa3)}
								</span>
								<span class="mono" title={p.expectedJa4}>
									{p.expectedJa4}
								</span>
							</div>
							<button
								type="button"
								class="primary"
								on:click={() => runSelfTest(p.name)}
								disabled={use(this.testing).map((t) => (t ? true : undefined))}
							>
								{use(this.testing).map((t) =>
									t === p.name ? "Testing…" : "Self-test"
								)}
							</button>
							{use(this.testResults[p.name]).map((r) =>
								r ? (
									<div
										class={
											r.match
												? "test-result test-pass"
												: "test-result test-fail"
										}
									>
										<div class="test-line">
											<span class={r.match ? "pass" : "fail"}>
												{r.match ? "MATCH" : "MISMATCH"}
											</span>
											<span>
												{r.engine} · {r.ms}ms
											</span>
										</div>
										{!r.match ? (
											<>
												<div class="mono test-diff">
													ja3: {shortJa3(r.measuredJa3)}
												</div>
												<div class="mono test-diff">
													ja4: {r.measuredJa4}
												</div>
												{r.diffs.length ? (
													<div class="test-diffs">
														diffs: {r.diffs.join(", ")}
													</div>
												) : null}
											</>
										) : null}
										<div class="test-note">{r.engineNote}</div>
										{r.ciphers.length ? (
											<div class="mono test-ciphers">
												{r.ciphers.join(",")}
											</div>
										) : null}
									</div>
								) : null
							)}
						</div>
					))}
				</div>
			</div>

			<div class="imp-section">
				<h3>Impersonated fetch</h3>
				<div class="fetch-row">
					<input
						type="text"
						class="fetch-url"
						value={use(this.fetchUrl)}
						spellcheck={false}
						placeholder="https://example.com"
						on:input={(e: InputEvent) => {
							this.fetchUrl = (e.target as HTMLInputElement).value;
						}}
					/>
					<select
						value={use(this.fetchProfile)}
						on:change={(e: Event) => {
							this.fetchProfile = (e.target as HTMLSelectElement).value;
						}}
					>
						{use(this.profiles).mapEach((p) => (
							<option value={p.name}>{p.label}</option>
						))}
					</select>
					<select
						value={use(this.fetchMethod)}
						on:change={(e: Event) => {
							this.fetchMethod = (e.target as HTMLSelectElement).value;
						}}
					>
						<option value="GET">GET</option>
						<option value="POST">POST</option>
						<option value="PUT">PUT</option>
						<option value="PATCH">PATCH</option>
						<option value="DELETE">DELETE</option>
						<option value="HEAD">HEAD</option>
					</select>
					<button
						type="button"
						class="primary"
						on:click={doFetch}
						disabled={use(this.fetching).map((f) => (f ? true : undefined))}
					>
						{use(this.fetching).map((f) => (f ? "Fetching…" : "Fetch"))}
					</button>
				</div>
				<div class="field">
					<span class="label">Request body (optional)</span>
					<textarea
						rows={2}
						value={use(this.fetchBody)}
						placeholder="JSON body sent with POST/PUT…"
						on:input={(e: InputEvent) => {
							this.fetchBody = (e.target as HTMLTextAreaElement).value;
						}}
					/>
				</div>
				{use(this.fetchResult).map((r) =>
					r ? (
						<div class="fetch-result">
							<div class="test-line">
								<span class={r.ok ? "pass" : "fail"}>
									{r.ok ? `HTTP ${r.status} ${r.statusText}` : "FAILED"}
								</span>
								<span>
									{r.engine || r.httpVersion
										? `${r.engine} · HTTP/${r.httpVersion}`
										: ""}{" "}
									{r.elapsedMs ? `· ${r.elapsedMs}ms` : ""}
								</span>
							</div>
							{r.error ? <div class="test-note">{r.error}</div> : null}
							{Object.keys(r.headers).length ? (
								<div class="mono test-ciphers">
									{Object.entries(r.headers)
										.filter(
											([k]) =>
												!["set-cookie"].includes(k)
										)
										.slice(0, 8)
										.map(([k, v]) => `${k}: ${v}`)
										.join("\n")}
								</div>
							) : null}
							{r.body ? (
								<pre class="fetch-body">{r.body}</pre>
							) : null}
						</div>
					) : null
				)}
			</div>

			<div class="imp-section">
				<h3>HTTP/3 &amp; WebTransport</h3>
				{use(this.h3).map((h3) =>
					h3 ? (
						<div class="h3-card">
							<div class="test-line">
								<span class={h3.http3.advertised ? "pass" : "fail"}>
									{h3.http3.advertised
										? "Alt-Svc ADVERTISED"
										: "Alt-Svc not advertised"}
								</span>
								<span class="mono">{h3.http3.altSvc ?? "—"}</span>
							</div>
							<div class="test-note">
								Server-native QUIC:{" "}
								{h3.http3.nativeServerQuic ? "yes" : "no (front end required)"}
							</div>
							<div class="test-note">
								WebTransport gateway: {h3.webTransport.supported} (
								{h3.webTransport.gatewayPath})
							</div>
							<p class="imp-engine-note">{h3.note}</p>
							<div class="fetch-row">
								<button
									type="button"
									class="primary"
									disabled={use(this.h3Toggling).map((t) =>
										t ? true : undefined
									)}
									on:click={() =>
										updateH3(
											h3.http3.advertised ? null : `h3=":443"; ma=86400`
										)
									}
								>
									{use(this.h3Toggling).map((t) =>
										t
											? "Updating…"
											: h3.http3.advertised
												? "Stop advertising h3"
												: "Advertise Alt-Svc h3"
									)}
								</button>
								<label class="field inline-row">
									<span class="label">WT gateway path</span>
									<input
										type="text"
										value={use(this.wtPathInput)}
										spellcheck={false}
										on:input={(e: InputEvent) => {
											this.wtPathInput = (e.target as HTMLInputElement).value;
										}}
									/>
								</label>
								<button
									type="button"
									disabled={use(this.h3Toggling).map((t) =>
										t ? true : undefined
									)}
									on:click={() => updateH3(undefined, this.wtPathInput)}
								>
									Apply path
								</button>
							</div>
						</div>
					) : (
						<p class="imp-engine-note">
							No HTTP/3 manifest reachable from this origin.
						</p>
					)
				)}
			</div>
		</div>
	);
};

ImpersonateView.style = css`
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

	.imp-header {
		margin-bottom: 14px;
		padding-bottom: 10px;
		border-bottom: 1px solid #222;
	}

	.imp-header h2 {
		margin: 0 0 6px;
		font-size: 1rem;
		font-weight: 600;
	}

	.imp-header p {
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

	.imp-engine-badge {
		font-family: ui-monospace, Consolas, monospace;
		font-size: 0.78rem;
		padding: 2px 8px;
		border: 1px solid #3a3a3a;
		background: #181818;
		color: #f5b864;
	}

	.imp-engine-curl {
		color: #a8a8a8;
		font-size: 0.78rem;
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

	.profile-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
		gap: 10px;
	}

	.profile-card {
		border: 1px solid #2a2a2a;
		background: #121212;
		padding: 10px;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.profile-head {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px;
	}

	.profile-name {
		font-weight: 600;
		font-size: 0.9rem;
	}

	.profile-version {
		color: #6f7680;
		font-size: 0.76rem;
	}

	.profile-meta {
		display: flex;
		gap: 12px;
		color: #a8a8a8;
		font-size: 0.76rem;
	}

	.profile-ja3 {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.mono {
		font-family: ui-monospace, Consolas, monospace;
		font-size: 0.72rem;
		color: #9fb4c7;
		word-break: break-all;
	}

	.test-result {
		border-left: 3px solid #333;
		padding: 6px 8px;
		background: #161616;
		font-size: 0.76rem;
		display: flex;
		flex-direction: column;
		gap: 3px;
	}

	.test-result.test-pass {
		border-left-color: #3f9d63;
	}

	.test-result.test-fail {
		border-left-color: #c25c5c;
	}

	.test-line {
		display: flex;
		justify-content: space-between;
		gap: 8px;
		flex-wrap: wrap;
		font-size: 0.76rem;
		color: #a8a8a8;
	}

	.pass {
		color: #6fce8f;
		font-weight: 600;
	}

	.fail {
		color: #e08a8a;
		font-weight: 600;
	}

	.test-diff {
		color: #d4c29c;
	}

	.test-diffs {
		color: #c88f6f;
		font-size: 0.72rem;
	}

	.test-note {
		color: #8f8f8f;
		font-size: 0.72rem;
		line-height: 1.45;
	}

	.test-ciphers {
		color: #6f7680;
		white-space: pre-wrap;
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

	.fetch-result {
		border: 1px solid #2a2a2a;
		background: #121212;
		padding: 10px;
		margin-top: 10px;
		display: flex;
		flex-direction: column;
		gap: 6px;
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

	.h3-card {
		border: 1px solid #2a2a2a;
		background: #121212;
		padding: 10px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	input,
	select,
	textarea {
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

	button:disabled {
		opacity: 0.55;
		cursor: default;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 4px;
		margin-bottom: 10px;
	}

	.label {
		color: #8f8f8f;
		font-size: 0.76rem;
	}

	.inline-row {
		flex-direction: row;
		align-items: center;
		gap: 6px;
		margin-bottom: 0;
	}

	.message.error {
		border: 1px solid #5c2e2e;
		background: #241212;
		color: #e08a8a;
		padding: 10px;
		margin-bottom: 12px;
		font-size: 0.8rem;
	}
`;

export default ImpersonateView;
