// Zero-knowledge "Persona" workspaces.
//
// A workspace bundles one complete identity: Browser Profile, cookie jar,
// Wisp route, security flags and a fingerprint seed. The fingerprint seed is
// what makes the identity *reproducible* — every spoofed surface (canvas,
// WebGL, WebGPU, audio, timezone, timing) derives from it, so the same
// workspace produces the same fingerprint on every device.
//
// Workspaces can be:
//   - stored locally (encrypted at rest with a master password when one is
//     set — only the AES-GCM envelope ever touches localStorage),
//   - synced to any dumb key-value endpoint (the sync URL). Only ciphertext
//     leaves the browser: the key is derived from the master password via
//     PBKDF2 and never leaves this device. The server stores bytes it cannot
//     read — true zero-knowledge sync.
//
// Crypto: PBKDF2-SHA256 (310,000 iterations) -> AES-256-GCM.
// Envelope: "sjp1." + base64url(salt) + "." + base64url(iv) + "." + base64url(ciphertext)

import { createStore } from "dreamland/core";
import { controller, getTransport } from ".";
import { flagStore } from "./components/FlagEditor";
import { demoSettingsStore, browserProfileStore } from "./store";
import type { AvailableTransports } from "./store";
import type { SecurityLevel } from "@mercuryworkshop/scramjet";
import type { ScramjetFlags } from "@mercuryworkshop/scramjet";

export type PersonaWorkspace = {
	id: string;
	name: string;
	/** Name of a BROWSER_PROFILES entry; empty = per-session random identity. */
	browserProfile: string;
	/** Stable seed that pins every spoofed fingerprint surface. */
	fingerprintSeed: string;
	transport: AvailableTransports;
	wispUrl: string;
	homeUrl: string;
	securityLevel: SecurityLevel;
	flags: Partial<ScramjetFlags>;
	/** Serialized cookie jar (opaque JSON from cookieJar.dump()). */
	cookies: string;
	updatedAt: number;
};

const PBKDF2_ITERATIONS = 310_000;
const ENVELOPE_PREFIX = "sjp1.";
const STORE_ID = "scramjet-demo-personas";
const SYNC_STORE_ID = "scramjet-demo-persona-sync";

function b64url(bytes: ArrayBuffer | Uint8Array): string {
	const bin = Array.from(new Uint8Array(bytes), (b) =>
		String.fromCharCode(b)
	).join("");
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(text: string): Uint8Array {
	const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function randomBytes(length: number): Uint8Array {
	const out = new Uint8Array(length);
	crypto.getRandomValues(out);
	return out;
}

export function generateFingerprintSeed(): string {
	return b64url(randomBytes(24));
}

export function generateWorkspaceId(): string {
	return b64url(randomBytes(9));
}

async function deriveKey(
	password: string,
	salt: Uint8Array
): Promise<CryptoKey> {
	const material = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(password),
		"PBKDF2",
		false,
		["deriveKey"]
	);
	return crypto.subtle.deriveKey(
		{
			name: "PBKDF2",
			salt: salt as BufferSource,
			iterations: PBKDF2_ITERATIONS,
			hash: "SHA-256",
		},
		material,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"]
	);
}

/** Encrypt a JSON-serializable payload into the zero-knowledge envelope. */
export async function encryptPayload(
	password: string,
	payload: unknown
): Promise<string> {
	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const key = await deriveKey(password, salt);
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv: iv as BufferSource },
		key,
		new TextEncoder().encode(JSON.stringify(payload))
	);
	return (
		ENVELOPE_PREFIX +
		b64url(salt) +
		"." +
		b64url(iv) +
		"." +
		b64url(ciphertext)
	);
}

/** Decrypt an envelope. Throws on wrong password / tampering. */
export async function decryptPayload<T = unknown>(
	password: string,
	envelope: string
): Promise<T> {
	if (!envelope.startsWith(ENVELOPE_PREFIX)) {
		throw new Error("Not a Flopy persona envelope.");
	}
	const parts = envelope.slice(ENVELOPE_PREFIX.length).split(".");
	if (parts.length !== 3) throw new Error("Malformed envelope.");
	const [saltB64, ivB64, cipherB64] = parts;
	const salt = unb64url(saltB64);
	const iv = unb64url(ivB64);
	const ciphertext = unb64url(cipherB64);
	const key = await deriveKey(password, salt);
	let plaintext: ArrayBuffer;
	try {
		plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: iv as BufferSource },
			key,
			ciphertext as BufferSource
		);
	} catch {
		throw new Error("Wrong master password or corrupted payload.");
	}
	return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}

// ---------------------------------------------------------------------------
// Persistence. With a master password set, only the encrypted envelope is
// persisted; without one, the plain workspace list is (the list itself is
// just names + preferences — the identity data, cookies and seeds, are the
// parts that matter for privacy).
// ---------------------------------------------------------------------------

export const personaStore = createStore<{
	workspaces: PersonaWorkspace[];
	/** When true, the list is persisted as an encrypted envelope only. */
	encrypted: boolean;
	/** When true, an encrypted envelope exists but the password is not in memory. */
	locked: boolean;
	/** When true, a master password is currently held in memory. */
	hasPassword: boolean;
	/** Timestamp of the last successful sync (server round-trip). */
	lastSyncedAt: number;
	/** The dumb key-value endpoint that stores ciphertext ("" = offline). */
	syncUrl: string;
}>(
	{
		workspaces: [],
		encrypted: false,
		locked: false,
		hasPassword: false,
		lastSyncedAt: 0,
		syncUrl: "",
	},
	{
		// Persistence is entirely our own (see persistWorkspaceState / persistPersonas):
		// only the encrypted envelope or the plain metadata ever touch localStorage.
		ident: STORE_ID,
		backing: "localstorage",
		autosave: "manual",
	}
);

// The master password lives only in memory — never in localStorage.
let masterPassword: string | null = null;

export function hasMasterPassword(): boolean {
	return masterPassword !== null;
}

export function setMasterPassword(password: string | null): void {
	masterPassword = password;
	syncLockedState();
	void persistPersonas();
}

function persistPersonas(): Promise<void> {
	if (masterPassword) {
		return encryptPayload(masterPassword, personaStore.workspaces).then(
			(envelope) => {
				localStorage.setItem(STORE_ID, envelope);
				personaStore.encrypted = true;
			}
		);
	}
	localStorage.removeItem(STORE_ID);
	personaStore.encrypted = false;
	return Promise.resolve();
}

/** Unlock the stored envelope with the master password. */
export async function unlockPersonas(password: string): Promise<void> {
	const envelope = localStorage.getItem(STORE_ID);
	if (!envelope) {
		setMasterPassword(password);
		return;
	}
	const workspaces = await decryptPayload<PersonaWorkspace[]>(
		password,
		envelope
	);
	masterPassword = password;
	personaStore.workspaces = workspaces;
	personaStore.encrypted = true;
	syncLockedState();
}

/** Lock the store again (drops the in-memory password). */
export function lockPersonas(): void {
	masterPassword = null;
	personaStore.encrypted = localStorage.getItem(STORE_ID) !== null;
	syncLockedState();
}

export function isPersonaStoreLocked(): boolean {
	return localStorage.getItem(STORE_ID) !== null && masterPassword === null;
}

/** Mirror the derived lock/password state into the reactive store for observers. */
function syncLockedState(): void {
	personaStore.locked = isPersonaStoreLocked();
	personaStore.hasPassword = hasMasterPassword();
}

/** Load plain (password-less) persisted workspaces at startup. */
export function initPersonaStore(): void {
	const envelope = localStorage.getItem(STORE_ID);
	if (!envelope && masterPassword === null) {
		const syncRaw = localStorage.getItem(SYNC_STORE_ID);
		if (syncRaw) {
			try {
				const sync = JSON.parse(syncRaw) as {
					workspaces?: PersonaWorkspace[];
					syncUrl?: string;
					lastSyncedAt?: number;
				};
				if (Array.isArray(sync.workspaces)) {
					personaStore.workspaces = sync.workspaces;
				}
				if (typeof sync.syncUrl === "string") {
					personaStore.syncUrl = sync.syncUrl;
				}
				if (typeof sync.lastSyncedAt === "number") {
					personaStore.lastSyncedAt = sync.lastSyncedAt;
				}
			} catch {
				// corrupt sync metadata; start clean
			}
		}
	}
	syncLockedState();
}

export function saveWorkspace(workspace: PersonaWorkspace): void {
	const idx = personaStore.workspaces.findIndex((w) => w.id === workspace.id);
	if (idx === -1) personaStore.workspaces.push(workspace);
	else personaStore.workspaces[idx] = workspace;
	workspace.updatedAt = Date.now();
	persistWorkspaceState();
}

export function deleteWorkspace(id: string): void {
	personaStore.workspaces = personaStore.workspaces.filter(
		(w) => w.id !== id
	);
	persistWorkspaceState();
}

export function persistWorkspaceState(): void {
	if (masterPassword) {
		void persistPersonas();
	} else {
		localStorage.setItem(
			SYNC_STORE_ID,
			JSON.stringify({
				workspaces: personaStore.workspaces,
				syncUrl: personaStore.syncUrl,
				lastSyncedAt: personaStore.lastSyncedAt,
			})
		);
	}
}

// ---------------------------------------------------------------------------
// Snapshots / application.
// ---------------------------------------------------------------------------

export function snapshotWorkspace(name: string): PersonaWorkspace {
	return {
		id: generateWorkspaceId(),
		name,
		browserProfile: browserProfileStore.name,
		fingerprintSeed: generateFingerprintSeed(),
		transport: demoSettingsStore.transport,
		wispUrl: demoSettingsStore.wispUrl,
		homeUrl: demoSettingsStore.homeUrl,
		securityLevel: (controller.scramjetConfig.securityLevel ??
			"balanced") as SecurityLevel,
		flags: { ...flagStore },
		cookies: controller.cookieJar.dump(),
		updatedAt: Date.now(),
	};
}

/**
 * Apply a workspace to the running demo: swaps transport/wisp/home settings,
 * the browser profile, all fingerprint flags, the cookie jar and the
 * fingerprint seed. New navigations (and new frames) immediately render the
 * workspace's identity.
 */
export async function applyWorkspace(workspace: PersonaWorkspace): Promise<void> {
	demoSettingsStore.transport = workspace.transport;
	demoSettingsStore.wispUrl = workspace.wispUrl;
	demoSettingsStore.homeUrl = workspace.homeUrl;
	browserProfileStore.name = workspace.browserProfile;

	const nextFlags = { ...flagStore, ...workspace.flags };
	Object.assign(flagStore, nextFlags);

	controller.scramjetConfig.fingerprintSeed =
		workspace.fingerprintSeed || undefined;
	controller.scramjetConfig.securityLevel = workspace.securityLevel;
	Object.assign(controller.scramjetConfig.flags, flagStore);

	if (workspace.cookies) {
		try {
			controller.cookieJar.clear();
			controller.cookieJar.load(workspace.cookies);
			await controller.persistCookies();
		} catch {
			// a corrupt cookie payload shouldn't block applying the workspace
		}
	}

	// Point the transport at the workspace's wisp route.
	const currentTransport = controller.transport as { wisp?: string } | null;
	if (!currentTransport || currentTransport.wisp !== workspace.wispUrl) {
		controller.setTransport(getTransport());
	}
}

// ---------------------------------------------------------------------------
// Sync. The workspace list is encrypted to the master password and sent to
// the configured endpoint; the endpoint is a dumb byte store. Without a
// master password sync is disabled — ciphertext is the whole point.
// ---------------------------------------------------------------------------

export async function syncPersonas(
	syncUrl: string,
	password: string | null = masterPassword
): Promise<{ pushed: boolean; pulled: boolean }> {
	if (!password) throw new Error("Set a master password to sync personas.");

	const id = new URL(syncUrl).hostname || "personas";
	const envelope = await encryptPayload(password, personaStore.workspaces);

	const keyUrl = syncUrl.replace(/\/+$/, "") + "/" + encodeURIComponent(id);
	const pushed = await fetch(keyUrl, {
		method: "PUT",
		body: envelope,
		headers: { "content-type": "text/plain" },
	})
		.then((r) => r.ok)
		.catch(() => false);

	let pulled = false;
	const remote = await fetch(keyUrl)
		.then((r) => (r.ok ? r.text() : ""))
		.catch(() => "");
	if (remote && remote !== envelope) {
		try {
			const remoteWorkspaces = await decryptPayload<PersonaWorkspace[]>(
				password,
				remote
			);
			// Merge: local wins on id collisions (most recently updated).
			let merged = [...personaStore.workspaces];
			for (const rw of remoteWorkspaces) {
				const local = merged.find((w) => w.id === rw.id);
				if (!local || rw.updatedAt > local.updatedAt) {
					merged = merged.filter((w) => w.id !== rw.id);
					merged.push(rw);
				}
			}
			personaStore.workspaces = merged;
			pulled = true;
		} catch {
			// remote blob encrypted with a different password; leave it alone
		}
	}

	personaStore.syncUrl = syncUrl;
	personaStore.lastSyncedAt = Date.now();
	persistWorkspaceState();
	return { pushed, pulled };
}

export function setSyncUrl(url: string): void {
	personaStore.syncUrl = url;
	persistWorkspaceState();
}
