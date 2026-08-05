import { ScramjetClient } from "@client/index";
import {
	addPrehealPatch,
	prehealHash,
	setPrehealPatches,
	setPrehealReportHandler,
	setSemanticCache,
	type PrehealReport,
	type SemanticPatch,
} from "@/shared/preheal";

// Predictive pre-healing client hook.
//
// The actual heuristic scan/patch runs inside `rewriteJs` (shared), so this
// module's job is the memory + persist + report scaffolding around it:
//
//   1. On load, hydrate the in-memory patch cache from IndexedDB so custom
//      (app/LLM) patches apply on THIS and every subsequent visit with zero
//      LLM latency — the "patch cache" half of zero-shot execution.
//   2. Hydrate the semantic cache from IndexedDB so return visits with the
//      same script content get cached patches applied instantly — the
//      "semantic cache" half of zero-shot execution.
//   3. Report every heuristic hit / referrer read the page-side rewriter
//      discovers to the embedding app (pre-heal request channel), so the app
//      can have an LLM produce a contextual fix.
//   4. Accept app-supplied patches on the `$scramjet$preheal$patch` channel,
//      apply them immediately (in-memory) and persist them (IndexedDB).
//   5. Accept LLM-generated patches on the `$scramjet$preheal$llm` channel,
//      apply them immediately and persist them in the semantic cache for
//      zero-shot execution on return visits.

const DB_NAME = "flopy-preheal";
const STORE = "patches";
const SEMANTIC_STORE = "semantic";
const REPORT_CHANNEL = "$scramjet$preheal$report";
const PATCH_CHANNEL = "$scramjet$preheal$patch";
const LLM_CHANNEL = "$scramjet$preheal$llm";

export const enabled = (client: ScramjetClient) => client.flagEnabled("preheal");

type PatchRecord = {
	key: string;
	url: string;
	find: string;
	replace: string;
};

type SemanticRecord = {
	key: string;
	scriptHash: string;
	patchHash: string;
	patches: Array<{ find: string; replace: string }>;
};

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
				const store = db.createObjectStore(STORE, { keyPath: "key" });
				store.createIndex("url", "url", { unique: false });
			}
			if (!db.objectStoreNames.contains(SEMANTIC_STORE)) {
				db.createObjectStore(SEMANTIC_STORE, { keyPath: "key" });
			}
		};
	});
}

// Use the UNPROXIED IDBFactory.open so the pre-heal cache is not frame-scoped
// (the client's indexeddbb hook namespaces sites' DBs per frame to prevent
// cross-frame correlation; a shared patch cache is exactly what we want to
// survive). Falls back to whatever `indexedDB` is if the native isn't stored.
function openPrehealDb(client: ScramjetClient): Promise<IDBDatabase | null> {
	const factory = (client.global as unknown as { indexedDB?: IDBFactory }).indexedDB;
	if (!factory) return Promise.resolve(null);
	const nativeOpen = client.natives.store["IDBFactory.prototype.open"];
	const open = typeof nativeOpen === "function" ? nativeOpen.bind(factory) : factory.open.bind(factory);
	if (typeof open !== "function") return Promise.resolve(null);
	return handleOpen(open(DB_NAME, 2)).catch(() => null);
}

async function loadPatches(db: IDBDatabase): Promise<Array<{ url: string; find: string; replace: string }>> {
	try {
		const tx = db.transaction(STORE, "readonly");
		const req = tx.objectStore(STORE).getAll();
		const recs = (await handleRequest(req)) as PatchRecord[];
		return recs.map((r) => ({ url: r.url, find: r.find, replace: r.replace }));
	} catch {
		return [];
	}
}

async function loadSemanticCache(db: IDBDatabase): Promise<SemanticPatch[]> {
	try {
		const tx = db.transaction(SEMANTIC_STORE, "readonly");
		const req = tx.objectStore(SEMANTIC_STORE).getAll();
		const recs = (await handleRequest(req)) as SemanticRecord[];
		return recs.map((r) => ({
			scriptHash: r.scriptHash,
			patchHash: r.patchHash,
			patches: r.patches,
		}));
	} catch {
		return [];
	}
}

function persistSemanticPatch(
	db: IDBDatabase,
	scriptHash: string,
	patchHash: string,
	patches: Array<{ find: string; replace: string }>
): void {
	try {
		const tx = db.transaction(SEMANTIC_STORE, "readwrite");
		tx.objectStore(SEMANTIC_STORE).put({
			key: `semantic-${scriptHash}`,
			scriptHash,
			patchHash,
			patches,
		} as SemanticRecord);
	} catch {}
}

export default function (client: ScramjetClient, self: typeof globalThis) {
	if (!client.flagEnabled("preheal")) return;

	// Only the top proxied frame maintains the cache + reporting; child
	// frames rely on it (matching the heal.ts framing).
	const frameTop = (self as unknown as { top?: unknown }).top;
	if (frameTop !== self) return;

	let pageUrl = "";
	try {
		pageUrl = client.url.href;
	} catch {}

	let db: IDBDatabase | null = null;

	void (async () => {
		db = await openPrehealDb(client);
		if (!db) return;

		// Hydrate custom patches from IndexedDB
		const patches = await loadPatches(db);
		const byUrl = new Map<string, Array<{ find: string; replace: string }>>();
		for (const p of patches) {
			const list = byUrl.get(p.url) ?? [];
			list.push({ find: p.find, replace: p.replace });
			byUrl.set(p.url, list);
		}
		for (const [url, list] of byUrl) {
			setPrehealPatches(url, list);
		}

		// Hydrate semantic cache from IndexedDB for zero-shot execution
		const semanticPatches = await loadSemanticCache(db);
		setSemanticCache(semanticPatches);
	})();

	// Report heuristic hits / referrer reads discovered by the page-side
	// rewriter so the app can request a contextual LLM fix.
	setPrehealReportHandler((report: PrehealReport) => {
		try {
			self.parent.postMessage(
				{
					[REPORT_CHANNEL]: {
						id: Math.random().toString(36).slice(2),
						url: pageUrl,
						source: report.url ?? null,
						kind: report.kind,
						snippet: report.snippet.slice(0, 2000),
					},
				},
				"*"
			);
		} catch {}
	});

	self.addEventListener("message", (ev: MessageEvent) => {
		// Custom patch channel: app-supplied patches (find/replace pairs)
		const patchPayload = ev.data?.[PATCH_CHANNEL];
		if (patchPayload && typeof patchPayload === "object") {
			if (typeof patchPayload.find === "string" && typeof patchPayload.replace === "string") {
				if (patchPayload.find.length === 0 || patchPayload.find.length > 2048) return;
				const url = typeof patchPayload.url === "string" && patchPayload.url ? patchPayload.url : pageUrl;
				addPrehealPatch(url, patchPayload.find, patchPayload.replace);
				if (db) {
					try {
						const tx = db.transaction(STORE, "readwrite");
						tx.objectStore(STORE).put({
							key: prehealHash(`${url}\x00${patchPayload.find}`),
							url,
							find: patchPayload.find,
							replace: patchPayload.replace,
						} as PatchRecord);
					} catch {}
				}
			}
			return;
		}

		// LLM patch channel: app/LLM-supplied patches with semantic caching
		const llmPayload = ev.data?.[LLM_CHANNEL];
		if (llmPayload && typeof llmPayload === "object") {
			if (
				typeof llmPayload.scriptHash !== "string" ||
				typeof llmPayload.patchHash !== "string" ||
				!Array.isArray(llmPayload.patches)
			)
				return;
			const patches = llmPayload.patches.filter(
				(p: unknown) =>
					typeof p === "object" &&
					p !== null &&
					typeof (p as { find?: unknown }).find === "string" &&
					typeof (p as { replace?: unknown }).replace === "string"
			);
			if (patches.length === 0) return;

			// Apply patches immediately in-memory
			for (const p of patches) {
				addPrehealPatch(null, p.find, p.replace);
			}

			// Persist in semantic cache for zero-shot execution on return visits
			if (db) {
				persistSemanticPatch(db, llmPayload.scriptHash, llmPayload.patchHash, patches);
			}

			// Also set in the in-memory semantic cache for immediate effect
			setSemanticCache([
				{
					scriptHash: llmPayload.scriptHash,
					patchHash: llmPayload.patchHash,
					patches: patches as Array<{ find: string; replace: string }>,
				},
			]);
			return;
		}
	});
}