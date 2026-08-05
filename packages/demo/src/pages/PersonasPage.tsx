import { css, type Component } from "dreamland/core";
import {
	type PersonaWorkspace,
	applyWorkspace,
	deleteWorkspace,
	decryptPayload,
	encryptPayload,
	isPersonaStoreLocked,
	lockPersonas,
	personaStore,
	snapshotWorkspace,
	syncPersonas,
	saveWorkspace,
	setMasterPassword,
	setSyncUrl,
	unlockPersonas,
} from "../persona";

const PersonasView: Component<
	{},
	{},
	{
		status: string;
		error: string;
		passwordInput: string;
		passwordConfirm: string;
		newName: string;
		unlockPassword: string;
		importPassword: string;
		syncUrlInput: string;
		syncing: boolean;
		nameInputs: Record<string, string>;
		refreshSnapshotOf: string;
	}
> = function () {
	this.status ??= "";
	this.error ??= "";
	this.passwordInput ??= "";
	this.passwordConfirm ??= "";
	this.newName ??= "";
	this.unlockPassword ??= "";
	this.importPassword ??= "";
	this.syncUrlInput ??= personaStore.syncUrl;
	this.syncing ??= false;
	this.nameInputs ??= {};
	this.refreshSnapshotOf ??= "";

	const showError = (err: unknown) => {
		this.error =
			err instanceof Error ? err.message : String(err ?? "unknown error");
		this.status = "";
	};
	const showStatus = (msg: string, clear = true) => {
		this.status = msg;
		if (clear) this.error = "";
	};

	const requireUnlocked = (): boolean => {
		if (!isPersonaStoreLocked()) return true;
		showError("Unlock with your master password first.");
		return false;
	};

	const createWorkspace = () => {
		if (!requireUnlocked()) return;
		const name = (this.newName || "New identity").trim();
		const ws = snapshotWorkspace(name);
		saveWorkspace(ws);
		this.newName = "";
		showStatus(`Workspace "${name}" saved from the current identity.`);
	};

	const refreshSnapshot = async (ws: PersonaWorkspace) => {
		this.refreshSnapshotOf = ws.id;
		// Keep the identity reproducible: preserve the seed, refresh state.
		const fresh = snapshotWorkspace(ws.name);
		fresh.id = ws.id;
		fresh.fingerprintSeed = ws.fingerprintSeed;
		// Re-pull the current cookie jar (snapshotWorkspace already did), keep
		// the earlier updatedAt until saveWorkspace bumps it.
		fresh.cookies = ws.cookies;
		saveWorkspace(fresh);
		this.refreshSnapshotOf = "";
		showStatus(`Workspace "${ws.name}" refreshed from current state.`);
	};

	const apply = async (ws: PersonaWorkspace) => {
		try {
			await applyWorkspace(ws);
			showStatus(
				`Applied "${ws.name}". New navigations now use this identity.`
			);
		} catch (err) {
			showError(err);
		}
	};

	const rename = (ws: PersonaWorkspace, name: string) => {
		if (!name.trim()) return;
		ws.name = name.trim();
		saveWorkspace(ws);
		showStatus("Renamed.");
	};

	const removeWorkspace = (ws: PersonaWorkspace) => {
		if (!confirm(`Delete workspace "${ws.name}"? This cannot be undone.`))
			return;
		deleteWorkspace(ws.id);
		showStatus("Deleted.");
	};

	const setPassword = async () => {
		try {
			if (this.passwordInput.length < 8) {
				throw new Error("Use a master password of at least 8 characters.");
			}
			if (this.passwordInput !== this.passwordConfirm) {
				throw new Error("Passwords do not match.");
			}
			setMasterPassword(this.passwordInput);
			this.passwordInput = "";
			this.passwordConfirm = "";
			showStatus(
				"Master password set. Workspaces are now encrypted at rest locally."
			);
		} catch (err) {
			showError(err);
		}
	};

	const unlock = async () => {
		try {
			await unlockPersonas(this.unlockPassword);
			this.unlockPassword = "";
			showStatus("Unlocked.");
		} catch (err) {
			showError(err);
		}
	};

	const exportEncrypted = async () => {
		if (!requireUnlocked()) return;
		try {
			const password = prompt("Master password for the export:");
			if (!password) return;
			const envelope = await encryptPayload(password, personaStore.workspaces);
			const blob = new Blob([envelope], { type: "text/plain" });
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = `flopy-personas-${new Date()
				.toISOString()
				.slice(0, 10)}.sjpersona`;
			link.click();
			URL.revokeObjectURL(url);
			showStatus(
				"Encrypted export downloaded. The blob needs this password to decrypt."
			);
		} catch (err) {
			showError(err);
		}
	};

	const importEncrypted = async (file: File) => {
		if (!requireUnlocked()) return;
		try {
			const envelope = (await file.text()).trim();
			if (!this.importPassword) {
				throw new Error("Enter the password used to encrypt this file, then re-import.");
			}
			const decoded = await decryptPayload<PersonaWorkspace[]>(
				this.importPassword,
				envelope
			);
			for (const ws of decoded) saveWorkspace(ws);
			this.importPassword = "";
			showStatus(`Imported ${decoded.length} workspace(s).`);
		} catch (err) {
			showError(err);
		}
	};

	const doSync = async () => {
		try {
			this.syncing = true;
			const result = await syncPersonas(this.syncUrlInput);
			showStatus(
				`Sync complete (${result.pushed ? "pushed" : "no push"}, ${
					result.pulled ? "pulled" : "no pull"
				}).`
			);
		} catch (err) {
			showError(err);
		} finally {
			this.syncing = false;
		}
	};

	return (
		<div class="personas-panel">
			<div class="personas-header">
				<h2>Personas / Workspaces</h2>
				<p>
					A workspace bundles one identity: Browser Profile, cookie jar,
					Wisp route and a reproducible fingerprint seed. The seed pins every
					spoofed surface, so the same workspace yields the same fingerprint
					on every device.
				</p>
			</div>

			{use(personaStore.locked).map((locked) =>
				locked ? (
					<div class="lockcard">
						<label class="field">
							<span class="label">Master password</span>
							<input
								type="password"
								value={use(this.unlockPassword)}
								placeholder="Unlock your encrypted workspaces"
								on:input={(e: InputEvent) => {
									this.unlockPassword = (e.target as HTMLInputElement).value;
								}}
							/>
						</label>
						<button type="button" class="primary" on:click={unlock}>
							Unlock
						</button>
					</div>
				) : (
					<div class="identity-grid">
						{use(personaStore.workspaces).mapEach((ws) => (
							<div class="workspace-card">
								<div class="ws-name-row">
									<input
										type="text"
										value={ws.name}
										spellcheck={false}
										on:change={(e: Event) =>
											rename(ws, (e.target as HTMLInputElement).value)
										}
									/>
									<span class="ws-seed" title="Reproducible fingerprint seed">
										seed {ws.fingerprintSeed.slice(0, 8)}…
									</span>
								</div>
								<div class="ws-meta">
									<span>
										{ws.browserProfile || "Random identity"} ·{" "}
										{ws.wispUrl}
									</span>
									<span class="ws-home">{ws.homeUrl}</span>
									<span class="ws-updated">
										{new Date(ws.updatedAt).toLocaleString()}
									</span>
								</div>
								<div class="ws-actions">
									<button
										type="button"
										class="primary"
										on:click={() => apply(ws)}
									>
										Apply
									</button>
									<button
										type="button"
										on:click={() => refreshSnapshot(ws)}
									>
										{use(this.refreshSnapshotOf).map((r) =>
											r === ws.id ? "Saving…" : "Refresh snapshot"
										)}
									</button>
									<button
										type="button"
										on:click={() => removeWorkspace(ws)}
									>
										Delete
									</button>
								</div>
							</div>
						))}
						{use(personaStore.workspaces).map((list) =>
							list.length === 0 ? (
								<div class="empty-state">
									No workspaces yet. Create one from the current identity
									below.
								</div>
							) : null
						)}
					</div>
				)
			)}

			<div class="section">
				<h3>Master password</h3>
				<p class="hint">
					Set once to encrypt the workspace store at rest and unlock
					end-to-end sync. Kept in memory only, never persisted.
				</p>
				<div class="field">
					<span class="label">New master password {`(≥ 8 chars)`}</span>
					<input
						type="password"
						value={use(this.passwordInput)}
						on:input={(e: InputEvent) => {
							this.passwordInput = (e.target as HTMLInputElement).value;
						}}
					/>
				</div>
				<div class="field">
					<span class="label">Confirm password</span>
					<input
						type="password"
						value={use(this.passwordConfirm)}
						on:input={(e: InputEvent) => {
							this.passwordConfirm = (e.target as HTMLInputElement).value;
						}}
					/>
				</div>
				<div class="actions">
					<button type="button" class="primary" on:click={setPassword}>
						Set / re-encrypt
					</button>
					{use(personaStore.hasPassword).map((hasPw) =>
						hasPw ? (
							<button
								type="button"
								on:click={() => {
									lockPersonas();
									showStatus("Locked. Workspaces are encrypted at rest.");
								}}
							>
								Lock
							</button>
						) : null
					)}
				</div>
			</div>

			<div class="section">
				<h3>Sync (zero-knowledge)</h3>
				<p class="hint">
					Sync the encrypted blob to any dumb key-value endpoint. The server
					stores ciphertext it cannot read; the key never leaves this
					device. Without a master password, sync is disabled.
				</p>
				<div class="field">
					<span class="label">Sync endpoint</span>
					<input
						type="text"
						value={use(this.syncUrlInput)}
						spellcheck={false}
						placeholder="https://kv.example.com/prefix"
						on:input={(e: InputEvent) => {
							this.syncUrlInput = (e.target as HTMLInputElement).value;
							setSyncUrl(this.syncUrlInput);
						}}
					/>
				</div>
				<div class="actions">
					<button type="button" class="primary" on:click={doSync}>
						{use(this.syncing).map((s) => (s ? "Syncing…" : "Sync now"))}
					</button>
					{use(personaStore.lastSyncedAt).map((t) =>
						t ? (
							<span class="hint">
								last synced {new Date(t).toLocaleString()}
							</span>
						) : null
					)}
				</div>
			</div>

			<div class="section">
				<h3>Create from current identity</h3>
				<div class="field">
					<input
						type="text"
						value={use(this.newName)}
						placeholder="e.g. Work account"
						on:input={(e: InputEvent) => {
							this.newName = (e.target as HTMLInputElement).value;
						}}
					/>
				</div>
				<div class="actions">
					<button type="button" class="primary" on:click={createWorkspace}>
						Save workspace
					</button>
				</div>
			</div>

			<div class="section">
				<h3>Encrypted export / import</h3>
				<div class="actions">
					<button type="button" on:click={exportEncrypted}>
						Export encrypted blob
					</button>
					<button
						type="button"
						on:click={() => {
							document.getElementById("personas-import-file")?.click();
						}}
					>
						Import encrypted blob
					</button>
					<input
						id="personas-import-file"
						type="file"
						accept=".sjpersona,text/plain"
						style="display:none"
						on:change={async (e: Event) => {
							const input = e.target as HTMLInputElement;
							const file = input.files?.[0];
							if (file) await importEncrypted(file);
							input.value = "";
						}}
					/>
					<label class="field inline-field">
						<span class="label">Import password</span>
						<input
							type="password"
							value={use(this.importPassword)}
							placeholder="Password the blob was encrypted with"
							on:input={(e: InputEvent) => {
								this.importPassword = (e.target as HTMLInputElement).value;
							}}
						/>
					</label>
				</div>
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

PersonasView.style = css`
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
	.personas-header {
		margin-bottom: 14px;
		padding-bottom: 10px;
		border-bottom: 1px solid #222;
	}
	.personas-header h2 {
		margin: 0 0 6px;
		font-size: 1rem;
		font-weight: 600;
	}
	.personas-header p {
		margin: 0;
		color: #a8a8a8;
		line-height: 1.45;
		font-size: 0.84rem;
	}
	.lockcard {
		border: 1px solid #2a2a2a;
		background: #121212;
		padding: 14px;
		max-width: 480px;
		margin-bottom: 14px;
	}
	.identity-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
		gap: 10px;
		margin-bottom: 18px;
	}
	.workspace-card {
		border: 1px solid #2a2a2a;
		background: #121212;
		padding: 10px;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.ws-name-row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.ws-name-row input {
		flex: 1;
		font-weight: 600;
		border: 1px solid #2a2a2a;
		border-radius: 0;
		background: #181818;
		color: #e5e7eb;
		font: inherit;
		padding: 0.35em 0.5em;
	}
	.ws-seed {
		color: #6f7680;
		font-family: ui-monospace, Consolas, monospace;
		font-size: 0.7rem;
	}
	.ws-meta {
		display: flex;
		flex-direction: column;
		gap: 2px;
		color: #a8a8a8;
		font-size: 0.78rem;
	}
	.ws-meta .ws-home,
	.ws-meta .ws-updated {
		color: #6f7680;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.ws-actions {
		display: flex;
		gap: 6px;
	}
	.empty-state {
		grid-column: 1 / -1;
		color: #6f7680;
		border: 1px dashed #2a2a2a;
		padding: 20px;
		text-align: center;
		font-size: 0.82rem;
	}
	.section {
		margin-top: 16px;
		padding-top: 12px;
		border-top: 1px solid #222;
		max-width: 720px;
	}
	.section h3 {
		margin: 0 0 4px;
		font-size: 0.92rem;
		font-weight: 600;
	}
	.hint {
		color: #8f8f8f;
		font-size: 0.78rem;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 6px;
		margin: 10px 0;
		max-width: 720px;
	}
	.field.inline-field {
		flex-direction: row;
		align-items: center;
		gap: 8px;
	}
	.label {
		font-size: 0.82rem;
		font-weight: 600;
	}
	input {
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
	input:focus {
		border-color: #4a4a4a;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		margin-top: 10px;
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
`;

export default PersonasView;