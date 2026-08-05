import { ScramjetClient } from "@client/index";
import { semanticDatasetKey } from "@/shared/semantic";
import { JSON_parse, JSON_stringify } from "@/shared/snapshot";

// Semantic UI reconstruction — page-side hook.
//
// The controller wraps raw JSON / GraphQL document navigations in a generated
// viewer page (see controller/src/semantic.ts): the dataset is embedded as
// `window.__SEMANTIC_DATASET__`, an htm+Preact runtime is inlined, and the
// normal scramjet inject scripts boot this client. This module then:
//
//   1. looks up a generated view in IndexedDB keyed by the dataset's semantic
//      hash — a repeat visit replays the UI with zero LLM latency,
//   2. on a miss, asks the embedding app for an LLM-generated (SWC-compiled
//      TSX) view and caches what comes back,
//   3. mounts the generated view; without one (no app / LLM / compile error)
//      it renders a built-in plain-DOM data viewer so the feature still works
//      fully offline.

const DB_NAME = "flopy-semantic";
const STORE = "views";
const REQUEST = "$scramjet$semantic$request";
const RESPONSE = "$scramjet$semantic$response";
const APP_TIMEOUT_MS = 60_000;
const MAX_CACHED_CODE = 512_000;
const MAX_VIEWS = 40;

export const enabled = (client: ScramjetClient) => client.flagEnabled("semanticUI");

type ViewRecord = { key: string; code: string; url: string; ts: number };

function handleRequest<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function handleOpen(req: IDBOpenDBRequest): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(STORE)) {
				db.createObjectStore(STORE, { keyPath: "key" });
			}
		};
	});
}

// Like preheal, use the UNPROXIED IDB factory so generated views survive the
// per-frame storage isolation and are shared across sites' frames.
function openViewDb(client: ScramjetClient): Promise<IDBDatabase | null> {
	try {
		const factory = (client.global as unknown as { indexedDB?: IDBFactory }).indexedDB;
		if (!factory) return Promise.resolve(null);
		const nativeOpen = client.natives.store["IDBFactory.prototype.open"];
		const open =
			typeof nativeOpen === "function"
				? (nativeOpen as (name: string, version: number) => IDBOpenDBRequest).bind(factory)
				: factory.open.bind(factory);
		if (typeof open !== "function") return Promise.resolve(null);
		return handleOpen(open(DB_NAME, 1)).catch(() => null);
	} catch {
		return Promise.resolve(null);
	}
}

async function getView(
	db: IDBDatabase | null,
	key: string
): Promise<ViewRecord | null> {
	if (!db) return null;
	try {
		const tx = db.transaction(STORE, "readonly");
		const req = tx.objectStore(STORE).get(key);
		const rec = (await handleRequest(req)) as ViewRecord | undefined;
		return rec ?? null;
	} catch {
		return null;
	}
}

async function putView(
	db: IDBDatabase | null,
	key: string,
	code: string,
	url: string
): Promise<void> {
	if (!db || code.length > MAX_CACHED_CODE) return;
	try {
		const tx = db.transaction(STORE, "readwrite");
		const store = tx.objectStore(STORE);
		store.put({ key, code, url, ts: Date.now() } as ViewRecord);
		// Keep the cache bounded: drop the oldest records once over the cap.
		const all = (await handleRequest(store.getAll())) as ViewRecord[];
		if (all.length > MAX_VIEWS) {
			all
				.sort((a, b) => a.ts - b.ts)
				.slice(0, all.length - MAX_VIEWS)
				.forEach((rec) => store.delete(rec.key));
		}
	} catch {}
}

export default function (client: ScramjetClient, self: typeof globalThis) {
	if (!client.flagEnabled("semanticUI")) return;
	const doc = (self as unknown as { document?: Document }).document;
	if (!doc) return;

	const dataset = (self as unknown as Record<string, unknown>).__SEMANTIC_DATASET__;
	if (dataset === undefined) return;
	const meta = ((self as unknown as Record<string, unknown>).__SEMANTIC_META__ ??
		{}) as Record<string, unknown>;

	let pageUrl = "";
	try {
		pageUrl = client.url.href;
	} catch {}

	const originUrl = typeof meta.url === "string" ? meta.url : pageUrl;
	const key =
		typeof meta.key === "string"
			? meta.key
			: semanticDatasetKey(dataset, originUrl);

	// Generated code is told to mount through `window.__SEMI_MOUNT__` and to
	// rewrite any URL-ish values through `window.__SEMI_REWRITE_URL__`.
	const htmPreact = (self as unknown as Record<string, unknown>).htmPreact as
		| Record<string, unknown>
		| undefined;
	if (htmPreact) {
		const g = self as unknown as Record<string, unknown>;
		if (typeof htmPreact.h === "function") g.h = htmPreact.h;
		if (typeof htmPreact.render === "function") g.render = htmPreact.render;
		if (typeof htmPreact.Component !== "undefined") g.Component = htmPreact.Component;
		// htm's standalone build bundles preact but does not re-export
		// Fragment; an identity function component is an equivalent fragment.
		g.Fragment = (props: { children?: unknown }) => props?.children;
		g.html = htmPreact.html;
	}
	(self as unknown as Record<string, unknown>).__SEMI_REWRITE_URL__ = (
		value: string
	) => {
		try {
			return client.rewriteUrl(String(value));
		} catch {
			return value;
		}
	};

	let root = doc.getElementById("semantic-root");
	if (!root || !root.isConnected) {
		root = doc.createElement("div");
		root.id = "semantic-root";
		doc.body?.appendChild(root);
	}

	// Show content as early as possible by rendering the fallback first, then
	// swap in the generated view if one is found.
	try {
		renderFallback(root, dataset, meta);
	} catch (err) {
		console.warn("[semantic] fallback render failed", err);
	}

	void (async () => {
		const db = await openViewDb(client);
		const cached = await getView(db, key);
		if (cached?.code) {
			if (tryMount(cached.code, root)) return;
		}

		const code = await requestFromApp({ key, url: originUrl, meta, dataset }, key);
		if (code) {
			await putView(db, key, code, originUrl);
			if (!tryMount(code, root)) {
				try {
					root.replaceChildren();
					renderFallback(root, dataset, meta, "Generated view failed — showing the built-in viewer.");
				} catch {}
			}
		}
	})();
}

function makeId() {
	return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function requestFromApp(
	info: { key: string; url: string; meta: Record<string, unknown>; dataset: unknown },
	key: string
): Promise<string | null> {
	return new Promise((resolve) => {
		if (
			typeof globalThis.parent === "undefined" ||
			(globalThis as unknown as { parent?: unknown }).parent === globalThis
		) {
			resolve(null);
			return;
		}
		const id = makeId();
		let settled = false;
		const cleanup = () => {
			settled = true;
			globalThis.removeEventListener("message", onMessage);
			clearTimeout(timer);
		};
		const finish = (code: string | null) => {
			if (settled) return;
			cleanup();
			resolve(code);
		};
		const onMessage = (ev: MessageEvent) => {
			const payload = (ev.data as Record<string, unknown> | undefined)?.[RESPONSE];
			if (!payload || typeof payload !== "object") return;
			if ((payload as Record<string, unknown>).id !== id) return;
			const code = (payload as Record<string, unknown>).code;
			finish(typeof code === "string" && code.length > 0 ? code : null);
		};
		const timer = setTimeout(() => finish(null), APP_TIMEOUT_MS);
		globalThis.addEventListener("message", onMessage);
		try {
			let sample: string;
			try {
				sample = JSON_stringify(info.dataset);
			} catch {
				sample = String(info.dataset);
			}
			globalThis.parent.postMessage(
				{
					[REQUEST]: {
						id,
						key,
						url: info.url,
						meta: info.meta,
						sample: sample.slice(0, 16_000),
						requestedAt: Date.now(),
					},
				},
				"*"
			);
		} catch (err) {
			finish(null);
			console.warn("[semantic] failed to ask the app for a view", err);
		}
	});
}

function tryMount(code: string, root: HTMLElement): boolean {
	try {
		const script = document.createElement("script");
		script.textContent = code;
		document.head.appendChild(script);
		script.remove();
		const mount = (globalThis as unknown as Record<string, unknown>).__SEMI_MOUNT__;
		if (typeof mount !== "function") return false;
		try {
			root.replaceChildren();
		} catch {}
		mount(root);
		return true;
	} catch (err) {
		console.warn("[semantic] mounting generated view failed", err);
		return false;
	}
}

// ---------------------------------------------------------------------------
// Built-in plain-DOM data viewer. Always available, so semantic UI pages are
// useful even when no LLM / app is in the picture.
// ---------------------------------------------------------------------------

const MAX_DEPTH = 6;
const MAX_PREVIEW_STR = 500;

function renderFallback(
	root: HTMLElement,
	dataset: unknown,
	meta: Record<string, unknown>,
	notice?: string
): void {
	root.replaceChildren();

	const wrap = document.createElement("div");
	wrap.className = "sj-fallback-wrap";

	const top = document.createElement("div");
	top.className = "sj-top";
	const pill = document.createElement("span");
	pill.className = "sj-pill";
	pill.textContent = typeof meta.kind === "string" ? meta.kind : "json";
	top.appendChild(pill);

	const status = document.createElement("span");
	status.className = "sj-status";
	status.textContent = `HTTP ${String(meta.status ?? "?")}`;
	top.appendChild(status);

	if (typeof meta.url === "string") {
		const url = document.createElement("span");
		url.className = "sj-url";
		url.textContent = meta.url;
		top.appendChild(url);
	}
	wrap.appendChild(top);

	if (notice) {
		const noticeEl = document.createElement("p");
		noticeEl.style.cssText =
			"color:#e0af68;font-size:12px;margin:0 0 10px;padding:0 16px";
		noticeEl.textContent = notice;
		wrap.appendChild(noticeEl);
	}

	const tree = document.createElement("div");
	tree.className = "sj-tree";
	tree.appendChild(valueNode(dataset, 0));
	wrap.appendChild(tree);

	const pre = document.createElement("pre");
	pre.className = "sj-fallback-raw";
	let pretty: string;
	try {
		pretty = JSON_stringify(dataset, null, 2).slice(0, MAX_PREVIEW_STR * 2);
	} catch {
		pretty = String(dataset);
	}
	pre.textContent =
		pretty.length >= MAX_PREVIEW_STR * 2 ? pretty + "\n… truncated" : pretty;
	wrap.appendChild(pre);

	root.appendChild(wrap);
}

function valueNode(value: unknown, depth: number): HTMLElement {
	if (value === null || value === undefined) {
		const el = document.createElement("span");
		el.style.cssText = COLOR_NULL;
		el.textContent = String(value);
		return el;
	}
	if (typeof value === "string") {
		const el = document.createElement("span");
		el.style.cssText = COLOR_STR;
		el.textContent = value.length > 260 ? `${value.slice(0, 260)}…` : value;
		el.title = "Click to copy";
		el.addEventListener("click", () => {
			try {
				navigator.clipboard.writeText(value);
			} catch {}
		});
		return el;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		const el = document.createElement("span");
		el.style.cssText = typeof value === "number" ? COLOR_NUM : COLOR_BOOL;
		el.textContent = String(value);
		return el;
	}
	if (typeof value !== "object") {
		const el = document.createElement("span");
		el.textContent = String(value);
		return el;
	}
	if (depth >= MAX_DEPTH) {
		const el = document.createElement("span");
		el.style.cssText = COLOR_NULL;
		el.textContent = arrayLen(value) > 0 ? "…" : "{}";
		return el;
	}
	return objectNode(value as Record<string, unknown>, depth + 1);
}

const COLOR_NULL = "color:#6b7d8a";
const COLOR_KEY = "color:#9aa5b8;font-weight:600";
const COLOR_STR = "color:#98c379";
const COLOR_NUM = "color:#d19a66";
const COLOR_BOOL = "color:#c678dd";

function arrayLen(value: unknown): number {
	return Array.isArray(value) ? value.length : 0;
}

function objectNode(obj: Record<string, unknown>, depth: number): HTMLElement {
	const entries = Object.entries(obj);
	const details = document.createElement("details");
	details.className = "sj-details";
	details.open = depth <= 2;
	const summary = document.createElement("summary");
	summary.className = "sj-summary";
	const isArray = Array.isArray(obj);
	const label = isArray ? `Array(${entries.length})` : `Object(${entries.length})`;
	summary.textContent = label;
	details.appendChild(summary);
	for (const [k, v] of entries) {
		const row = document.createElement("div");
		row.style.cssText = "margin:2px 0;display:flex;gap:8px;align-items:baseline";
		const key = document.createElement("span");
		key.style.cssText = COLOR_KEY;
		key.textContent = isArray ? `[${k}]` : k;
		row.appendChild(key);
		row.appendChild(valueNode(v, depth));
		details.appendChild(row);
	}
	return details;
}