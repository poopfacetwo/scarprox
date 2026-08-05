// sw.ts

/// <reference lib="WebWorker" />
/// <reference types="@types/serviceworker" />
import { RpcHelper } from "@mercuryworkshop/rpc";
import type {
	Controllerbound,
	SWbound,
	SwStats,
	TransferResponse,
} from "./types";
import type { RawHeaders } from "@mercuryworkshop/proxy-transports";

function makeId(): string {
	return Math.random().toString(36).substring(2, 10);
}

// ---------------------------------------------------------------------------
// Runtime counters, readable from the demo dashboard via the `getStats` RPC.
// ---------------------------------------------------------------------------
const swStats = {
	assetCacheHits: 0,
	assetCacheMisses: 0,
	blocked: 0,
};

// Ring buffer of recent routing decisions, surfaced on error pages as
// "Copy diagnostics" and through the `getStats` RPC.
const DIAGNOSTICS_LIMIT = 100;
const diagnosticsLog: string[] = [];
function pushDiagnostic(line: string) {
	diagnosticsLog.push(line);
	if (diagnosticsLog.length > DIAGNOSTICS_LIMIT) {
		diagnosticsLog.splice(0, diagnosticsLog.length - DIAGNOSTICS_LIMIT);
	}
}

function snapshotSwStats(inFlight: number): SwStats {
	return {
		assetCacheHits: swStats.assetCacheHits,
		assetCacheMisses: swStats.assetCacheMisses,
		blocked: swStats.blocked,
		assetCacheEntries: sharedAssetStore.size,
		tabs: tabs.length,
		inFlight,
		diagnostics: [...diagnosticsLog],
	};
}

// ---------------------------------------------------------------------------
// Debug logging. Toggle at registration time via `?sjdebug=1` on the SW url,
// or at runtime by posting { $controller$setDebug: true } from the controller
// page. Logs every intercepted request with its outcome (asset-cache hit,
// controller round trip, failure) so proxy debugging doesn't require a packet
// sniffer.
// ---------------------------------------------------------------------------
let debugEnabled =
	typeof self.location !== "undefined" &&
	new URL(self.location.href).searchParams.get("sjdebug") === "1";

function debugLog(...args: unknown[]) {
	pushDiagnostic(args.map((a) => String(a)).join(" "));
	if (debugEnabled) {
		console.debug("[sj-debug]", ...args);
	}
}

// ---------------------------------------------------------------------------
// Request timeout + circuit breaker.
//
// A hung Wisp connection or a dead Controller RPC would otherwise hang the
// tab indefinitely. Every controller round trip gets a hard timeout; on
// timeout the SW synthesizes a 504 (or a friendly retry page for documents).
// After N consecutive failures a tab's circuit opens for a cooldown window,
// failing fast instead of piling requests onto a dead controller.
// ---------------------------------------------------------------------------
const RPC_TIMEOUT_MS = 30_000;
const CIRCUIT_BREAKER_FAILURES = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 15_000;

/**
 * Whether a request failure means the tunnel/controller itself is dead, as
 * opposed to the remote site refusing that one request. Only transport-death
 * failures count toward the circuit breaker: a host with TLS issues (e.g.
 * libcurl "SSL connect error") or a 5xx from the origin says nothing about
 * the proxy's health, and opening the breaker over it would blank the whole
 * tab for the cooldown window.
 */
function isTransportDownError(e: unknown): boolean {
	const msg = (e as Error)?.message ?? String(e);
	if (/Request failed with error code \d+/.test(msg)) return false;
	if (/SSL connect error|CURLE_/i.test(msg)) return false;
	if (/timed out/i.test(msg)) return true;
	if (/port is closed|InvalidStateError|MessagePort/i.test(msg)) return true;
	return false;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`RPC timed out after ${ms}ms`)),
			ms
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			}
		);
	});
}

// ---------------------------------------------------------------------------
// Two-level asset cache.
//
// Level 1 (shared store): Map<canonicalKey, Map<framePrefix, CachedEntry>>
// keyed by the *unrewritten* URL plus a cookie-context fingerprint (the
// controller id — each Controller owns its cookie jar). Two frames of the
// same controller serving the same image hit one entry instead of paying a
// full RPC round trip each. Level 2 (per-tab index): a lightweight
// Map<tabPrefix, Set<canonicalKey>> that maps frames onto the shared store so
// entries can be evicted when a tab closes and accounted per tab.
//
// Only GET requests for image/font/media destinations are considered, and
// only fresh (per Cache-Control max-age / Expires) entries are served. Since
// these destinations are never rewritten, the stored bytes are identical
// across frames of the same cookie context, which is what makes sharing safe.
// ---------------------------------------------------------------------------
const MIN_CACHEABLE_MAX_AGE_SECONDS = 300;
const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_SHARED_ASSET_ENTRIES = 512;
const CACHED_AT_HEADER = "x-sj-asset-cached-at";
const ASSET_CACHEABLE_DESTINATIONS = new Set(["image", "font", "media"]);

type CachedEntry = {
	response: Response;
	expiresAt: number;
};

// canonicalKey -> framePrefix -> entry
const sharedAssetStore = new Map<string, Map<string, CachedEntry>>();
// tabPrefix -> canonicalKeys it currently uses
const tabAssetIndex = new Map<string, Set<string>>();

function openAssetCache(): Promise<Cache> {
	return caches.open("scramjet-asset-cache-v1");
}

function isAssetCacheCandidate(request: Request): boolean {
	if (request.method !== "GET") return false;
	if (!ASSET_CACHEABLE_DESTINATIONS.has(request.destination)) return false;
	const mode = request.cache;
	// Respect the request's cache mode: never short-circuit the network for
	// modes that explicitly ask for fresh data.
	if (mode === "no-store" || mode === "reload" || mode === "no-cache")
		return false;
	return true;
}

/**
 * The unrewritten URL of an intercepted request, plus the cookie-context
 * fingerprint (controller id), or null if the URL isn't in this tab's prefix.
 * This is the key the shared cache is indexed by. Incognito frames (isolated
 * cookie jar) get their own key namespace so their cached bytes can never
 * leak into (or be served from) the regular session.
 */
function canonicalKeyFor(
	tabPrefix: string,
	controllerId: string,
	url: URL
): string | null {
	if (!url.pathname.startsWith(tabPrefix)) return null;
	const remainder = url.pathname.slice(tabPrefix.length);
	// The first path segment after the controller prefix is the frame id;
	// "incognito" markers never appear here because incognito frames use the
	// same prefix shape — the SW learns about them via $sw$incognitoFrame.
	const frameId = remainder.split("/")[0];
	if (!frameId) return null;
	const framePrefix = tabPrefix + frameId + "/";
	const isIncognito = incognitoFramePrefixes.has(framePrefix);

	const encoded = remainder.slice(frameId.length + 1);
	let canonical: URL;
	try {
		canonical = new URL(decodeURIComponent(encoded));
	} catch {
		return null;
	}
	// Drop proxy-injected tracking params (sj$...) so requests that only
	// differ in metadata share an entry.
	for (const key of [...canonical.searchParams.keys()]) {
		if (key.startsWith("sj$")) {
			canonical.searchParams.delete(key);
		}
	}
	return controllerId + (isIncognito ? "::incognito::" : "::") + canonical.href;
}

/** Seconds until the stored response goes stale, or null if never fresh. */
function storedAssetTtl(stored: Response): number | null {
	const cc = stored.headers.get("cache-control");
	if (cc) {
		for (const part of cc.split(",")) {
			const trimmed = part.trim().toLowerCase();
			if (trimmed === "no-store" || trimmed === "no-cache") return 0;
			if (trimmed.startsWith("max-age=")) {
				const n = parseInt(trimmed.slice("max-age=".length), 10);
				if (Number.isFinite(n) && n >= 0) return n;
			}
		}
	}
	const expires = stored.headers.get("expires");
	if (expires) {
		const ms = Date.parse(expires);
		if (Number.isFinite(ms)) {
			return Math.max(0, (ms - Date.now()) / 1000);
		}
	}
	return null;
}

function evictIfOverBudget() {
	if (sharedAssetStore.size <= MAX_SHARED_ASSET_ENTRIES) return;
	// Simple LRU-ish eviction: drop the oldest entries (by iteration order,
	// which reflects insertion order for Maps) until back under budget.
	let toEvict = sharedAssetStore.size - MAX_SHARED_ASSET_ENTRIES;
	for (const [key, frames] of sharedAssetStore) {
		if (toEvict <= 0) break;
		sharedAssetStore.delete(key);
		for (const [, entry] of frames) {
			entry.response.body?.cancel().catch(() => {});
		}
		for (const [, keys] of tabAssetIndex) {
			keys.delete(key);
		}
		toEvict--;
	}
}

async function tryServeAssetFromCache(
	request: Request,
	canonicalKey: string | null,
	tabPrefix: string
): Promise<Response | null> {
	if (!canonicalKey || !isAssetCacheCandidate(request)) return null;

	// Level 1: the shared in-memory store.
	const frames = sharedAssetStore.get(canonicalKey);
	if (frames) {
		const entry = frames.get(tabPrefix);
		if (entry && entry.expiresAt > Date.now()) {
			swStats.assetCacheHits++;
			debugLog("asset-cache hit (shared)", request.url);
			// Never hand out the stored Response itself: its body is a
			// single-use stream, so the first consumer would drain it and
			// every later consumer would get an empty body (ERR_FAILED).
			// Clone keeps each consumer on its own stream.
			return entry.response.clone();
		}
	}

	// Level 2 fallback: Cache API persistence (survives SW restarts).
	try {
		const cache = await openAssetCache();
		const stored = await cache.match(request);
		if (!stored) {
			swStats.assetCacheMisses++;
			return null;
		}

		const cachedAt = Number(stored.headers.get(CACHED_AT_HEADER) ?? 0);
		const ttl = storedAssetTtl(stored);
		const fresh =
			cachedAt > 0 && ttl !== null && (Date.now() - cachedAt) / 1000 < ttl;
		if (!fresh) {
			swStats.assetCacheMisses++;
			return null;
		}

		// Re-index into the shared store so subsequent hits skip the Cache API.
		if (canonicalKey) {
			let frames = sharedAssetStore.get(canonicalKey);
			if (!frames) {
				frames = new Map();
				sharedAssetStore.set(canonicalKey, frames);
			}
			frames.set(tabPrefix, {
				response: stored,
				expiresAt: cachedAt + ttl * 1000,
			});
			let keys = tabAssetIndex.get(tabPrefix);
			if (!keys) {
				keys = new Set();
				tabAssetIndex.set(tabPrefix, keys);
			}
			keys.add(canonicalKey);
		}

		swStats.assetCacheHits++;
		debugLog("asset-cache hit (cache api)", request.url, `ttl=${ttl}s`);
		return stored;
	} catch (e) {
		// Cache API failures must never break the actual request.
		console.error("[sj-debug] asset cache lookup failed:", e);
		return null;
	}
}

async function tryStoreAssetInCache(
	request: Request,
	response: Response,
	canonicalKey: string | null,
	tabPrefix: string
): Promise<void> {
	if (!canonicalKey || !isAssetCacheCandidate(request)) return;
	if (response.status !== 200) return;

	const contentType = response.headers.get("content-type") ?? "";
	if (!/^(image|font|audio|video)\//.test(contentType)) return;

	const ttl = storedAssetTtl(response);
	if (ttl === null || ttl < MIN_CACHEABLE_MAX_AGE_SECONDS) return;

	try {
		const buffered = await response.clone().arrayBuffer();
		if (buffered.byteLength > MAX_ASSET_BYTES) return;

		const headers = new Headers(response.headers);
		headers.set(CACHED_AT_HEADER, String(Date.now()));
		const toStore = new Response(buffered, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});

		// Level 1: shared in-memory store + per-tab index.
		let frames = sharedAssetStore.get(canonicalKey);
		if (!frames) {
			frames = new Map();
			sharedAssetStore.set(canonicalKey, frames);
		}
		frames.set(tabPrefix, {
			response: toStore,
			expiresAt: Date.now() + ttl * 1000,
		});
		let keys = tabAssetIndex.get(tabPrefix);
		if (!keys) {
			keys = new Set();
			tabAssetIndex.set(tabPrefix, keys);
		}
		keys.add(canonicalKey);
		evictIfOverBudget();

		// Level 2: Cache API persistence for SW restarts. put() consumes the
		// response body, so store a clone and keep the shared entry's body
		// intact for future Level-1 hits.
		const cache = await openAssetCache();
		await cache.put(request, toStore.clone());
		debugLog(
			"asset-cache stored",
			request.url,
			`${buffered.byteLength} bytes`
		);
	} catch (e) {
		// best effort only; never let a cache write fail the request
		console.error("[sj-debug] asset cache store failed:", e);
	}
}

// ---------------------------------------------------------------------------
// Cookie sync (robust version).
//
// Every cookie operation gets a monotonic sequence number. The SW applies
// broadcasts to clients and retries un-ACKed operations with exponential
// backoff instead of a single 1s timeout. Clients apply operations in order
// (ignoring anything at or below the last applied seq) and ACK the seq they
// processed, so the SW knows exactly how far each client has caught up.
// Navigation responses additionally embed the cookie jar snapshot plus the
// current seq (see controller index.ts), so a freshly-loaded page can tell
// whether a late-arriving broadcast is stale.
// ---------------------------------------------------------------------------
let cookieSeqCounter = 0;
const cookieResolvers: Record<string, (seq: number) => void> = {};
const pendingCookieBroadcasts = new Map<
	number,
	{ cookies: unknown; options: unknown; attempts: number }
>();
const COOKIE_ACK_TIMEOUT_MS = 1500;
const COOKIE_RETRY_BACKOFF_MS = 2000;
const COOKIE_MAX_ATTEMPTS = 4;

function broadcastCookieSync(
	seq: number,
	cookies: unknown,
	options: unknown
): Promise<void> {
	return new Promise<void>((resolve) => {
		let attempts = 0;
		const send = async () => {
			attempts++;
			const clients = await self.clients.matchAll();
			const ids: string[] = [];

			// Navigation fetches (document/iframe) deliver cookies via the
			// inject script's embedded cookieJar dump — the destination page
			// doesn't have inject.ts loaded yet to ack, so awaiting would
			// deadlock. Broadcast so any already-loaded clients can update
			// their jars, but don't wait for the nav destinations.
			const isNavigation =
				options &&
				(typeof options === "object") &&
				((options as { destination?: string }).destination ===
					"document" ||
					(options as { destination?: string }).destination ===
						"iframe");

			let anyToAck = false;
			for (const client of clients) {
				const id = makeId();
				ids.push(id);
				client.postMessage({
					$controller$setCookie: {
						cookies,
						options,
						id,
						seq,
					},
				});
				if (!isNavigation) {
					anyToAck = true;
				}
			}

			if (!anyToAck) {
				// Nothing on this pass could ack (only navigation clients
				// exist right now). The embedded jar snapshot covers them, so
				// consider the broadcast delivered.
				resolve();
				return;
			}

			let acked = false;
			const ackPromise = new Promise<void>((resolveAck) => {
				const onAck = (seq: number) => {
					acked = true;
					resolveAck();
				};
				for (const id of ids) {
					cookieResolvers[id] = onAck;
				}
			});

			const timeout = new Promise<void>((resolveTimeout) => {
				setTimeout(resolveTimeout, COOKIE_ACK_TIMEOUT_MS);
			});

			await Promise.race([ackPromise, timeout]);

			// Clean up all resolvers for this attempt.
			for (const id of ids) {
				delete cookieResolvers[id];
			}

			if (acked) {
				resolve();
				return;
			}

			// Exponential backoff retry.
			if (attempts < COOKIE_MAX_ATTEMPTS) {
				pendingCookieBroadcasts.set(seq, { cookies, options, attempts });
				setTimeout(() => {
					pendingCookieBroadcasts.delete(seq);
					send();
				}, COOKIE_RETRY_BACKOFF_MS * attempts);
			} else {
				console.error(
					"cookie sync: giving up after " +
						COOKIE_MAX_ATTEMPTS +
						" un-ACKed attempts (seq " +
						seq +
						")"
				);
				resolve();
			}
		};
		void send();
	});
}

// ---------------------------------------------------------------------------
// MessageChannel backpressure.
//
// The SW waits for the Controller to return a full rewritten body per
// request. Under load (many tabs, heavy pages) the Controller's message
// queue can back up with no flow control. We cap the number of in-flight
// controller round trips per tab and hold non-navigation requests in a FIFO
// queue until capacity frees up. Navigation requests always bypass the gate
// — they drive the visible UI and can't be meaningfully delayed.
//
// The cap is derived from the device's memory so SPAs that legitimately
// fire 50+ parallel requests (JS chunks, API calls, media) on a strong
// machine aren't throttled by a conservative constant, while low-memory
// devices still get flow control.
// ---------------------------------------------------------------------------
const MIN_INFLIGHT_PER_TAB = 12;
const MAX_INFLIGHT_PER_TAB = 30;

function maxInflightPerTab(): number {
	// navigator.deviceMemory: 0.25..8 (Chrome); undefined elsewhere
	const mem = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
	if (typeof mem === "number") {
		if (mem >= 8) return MAX_INFLIGHT_PER_TAB;
		if (mem >= 4) return 24;
		if (mem >= 2) return 16;
	}
	// Unknown memory: assume a mid-range device rather than a phone.
	return 24;
}

const cookieResolversLegacy: Record<string, (value: void) => void> = {};
addEventListener("message", (e) => {
	if (!e.data) return;
	if (typeof e.data != "object") return;

	if (e.data.$controller$setDebug === true) {
		debugEnabled = true;
		debugLog("debug logging enabled");
		return;
	}
	if (e.data.$controller$setDebug === false) {
		debugEnabled = false;
		return;
	}

	if (e.data.$sw$setCookieDone && typeof e.data.$sw$setCookieDone == "object") {
		const done = e.data.$sw$setCookieDone;

		const resolver = cookieResolversLegacy[done.id];
		if (resolver) {
			resolver();
			delete cookieResolversLegacy[done.id];
		}
		const seqResolver = cookieResolvers[done.id];
		if (seqResolver) {
			// Clients ack with their id only (they don't echo the seq back),
			// so any ack for a pending id counts as delivered.
			seqResolver(0);
			delete cookieResolvers[done.id];
		}
	}

	if (
		e.data.$sw$initRemoteTransport &&
		typeof e.data.$sw$initRemoteTransport == "object"
	) {
		const { port, prefix } = e.data.$sw$initRemoteTransport;

		const relevantcontroller = tabs.find((tab) =>
			new URL(prefix).pathname.startsWith(tab.prefix)
		);
		if (!relevantcontroller) {
			console.error("No relevant controller found for transport init");
			return;
		}
		relevantcontroller.rpc.call("initRemoteTransport", port, [port]);
	}

	if (e.data.$controller$setBlocklist) {
		blocklistPatterns = Array.isArray(e.data.$controller$setBlocklist)
			? e.data.$controller$setBlocklist.map(String)
			: [];
		debugLog("blocklist updated", blocklistPatterns.length, "patterns");
	}
});

// ---------------------------------------------------------------------------
// Built-in ad / tracker blocking.
//
// A lightweight hosts-file-style filter applied at the SW level, *before*
// the controller or transport opens a connection. If a request is blocked we
// return a synthetic 200 with an empty body for scripts/images rather than
// letting it hang or fail ugly; documents get a small placeholder page.
// The pattern list is configurable from the controller page via
// `$controller$setBlocklist` and ships with a minimal default.
// ---------------------------------------------------------------------------
let blocklistPatterns: string[] = [
	"doubleclick.net",
	"googlesyndication.com",
	"googleadservices.com",
	"google-analytics.com",
	"googletagmanager.com",
	"googletagservices.com",
	"facebook.com/tr",
	"connect.facebook.net",
	"scorecardresearch.com",
	"criteo.com",
	"taboola.com",
	"outbrain.com",
	"adnxs.com",
	"rubiconproject.com",
	"amazon-adsystem.com",
];

function isBlocked(url: URL): boolean {
	if (blocklistPatterns.length === 0) return false;
	const href = url.href;
	for (const pattern of blocklistPatterns) {
		if (pattern.startsWith("regex:")) {
			try {
				if (new RegExp(pattern.slice("regex:".length)).test(href)) {
					return true;
				}
			} catch {
				// invalid pattern, ignore
			}
		} else if (href.includes(pattern)) {
			return true;
		}
	}
	return false;
}

function escapeHtml(text: string): string {
	return text.replace(/[<>&]/g, (c) =>
		({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c] ?? c)
	);
}

function blockedResponse(request: Request): Response {
	const diagnostics = buildDiagnostics(request, 200, "blocked");
	if (request.destination === "document" || request.destination === "iframe") {
		return new Response(
			`<!DOCTYPE html><html><head><title>Blocked by Flopy</title></head>` +
				`<body style="font-family:system-ui;background:#0f0f0f;color:#e5e7eb;display:grid;place-items:center;height:100vh;margin:0">` +
				`<div style="text-align:center"><h1>Request blocked</h1>` +
				`<p>${escapeHtml(request.url)}</p>` +
				`<p>This address matches an ad/tracker blocklist pattern.</p>` +
				`<button onclick="location.reload()">Retry</button>` +
				diagButton(diagnostics) +
				`</div></body></html>`,
			{
				status: 200,
				headers: { "Content-Type": "text/html" },
			}
		);
	}
	// scripts / images / media: a synthetic 200 with an empty body
	return new Response(null, { status: 200 });
}

// ---------------------------------------------------------------------------
// Error-page diagnostics.
//
// Every synthetic error page embeds a JSON blob of the request, its outcome,
// and the SW's recent routing log, with a one-click "Copy diagnostics"
// button. Users can paste that straight into a bug report.
// ---------------------------------------------------------------------------
function buildDiagnostics(
	request: Request,
	status: number,
	outcome: string
): Record<string, unknown> {
	return {
		timestamp: new Date().toISOString(),
		url: request.url,
		destination: request.destination,
		mode: request.mode,
		method: request.method,
		status,
		outcome,
		swStats: {
			assetCacheHits: swStats.assetCacheHits,
			assetCacheMisses: swStats.assetCacheMisses,
			blocked: swStats.blocked,
			tabs: tabs.length,
		},
		log: diagnosticsLog.slice(-40),
	};
}

function diagButton(diagnostics: Record<string, unknown>): string {
	const json = escapeHtml(JSON.stringify(diagnostics, null, 2));
	return (
		`<button id="copy-diag" style="margin-left:0.5em;padding:0.6em 1.4em;border:1px solid #4a4a4a;background:#1f1f1f;color:#e5e7eb;cursor:pointer;border-radius:6px">Copy diagnostics</button>` +
		`<script>document.getElementById("copy-diag").onclick=()=>{` +
		`const payload=${json};` +
		`navigator.clipboard.writeText(JSON.stringify(payload,null,2)).then(()=>{` +
		`const b=document.getElementById("copy-diag");b.textContent="Copied!";setTimeout(()=>b.textContent="Copy diagnostics",1500);` +
		`}).catch(()=>alert("Clipboard blocked; copy from the console (window.__sjDiag)."));` +
		`window.__sjDiag=payload;` +
		`};</script>`
	);
}

// ---------------------------------------------------------------------------
// Graceful degradation: friendly error pages.
// ---------------------------------------------------------------------------
function tunnelDownResponse(request: Request): Response {
	const isDocument =
		request.destination === "document" || request.destination === "iframe";
	if (isDocument) {
		return new Response(
			`<!DOCTYPE html><html><head><title>Connection lost</title></head>` +
				`<body style="font-family:system-ui;background:#0f0f0f;color:#e5e7eb;display:grid;place-items:center;height:100vh;margin:0">` +
				`<div style="text-align:center"><h1>Proxy tunnel unavailable</h1>` +
				`<p>The controller could not reach the transport. This can happen if the Wisp server is down or the connection was interrupted.</p>` +
				`<p style="font-size:0.85em;color:#9ca3af">${escapeHtml(request.url)}</p>` +
				`<button onclick="location.reload()" style="margin-top:1em;padding:0.6em 1.4em;border:1px solid #4a4a4a;background:#1f1f1f;color:#e5e7eb;cursor:pointer;border-radius:6px">Retry</button>` +
				diagButton(buildDiagnostics(request, 504, "tunnel-unavailable")) +
				`</div></body></html>`,
			{
				status: 504,
				headers: { "Content-Type": "text/html" },
			}
		);
	}
	return new Response("Proxy tunnel unavailable", { status: 504 });
}

// ---------------------------------------------------------------------------
// Download interception.
//
// A response with Content-Disposition: attachment can't trigger a browser
// download from inside an iframe — the SW is the only place that can see the
// bytes and redirect them to the app. We stream the body to all clients as
// `$sw$download` messages (chunk by chunk, so progress is real) and hand the
// frame a clean 200 instead of the binary blob.
// ---------------------------------------------------------------------------
function attachmentFilename(response: Response): string | null {
	const cd = response.headers.get("content-disposition");
	if (!cd || !/attachment/i.test(cd)) return null;
	const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
	if (!match) return "download";
	try {
		return decodeURIComponent(match[1]) || "download";
	} catch {
		return match[1] || "download";
	}
}

async function forwardDownload(
	url: string,
	filename: string,
	response: Response,
	destination: string
): Promise<void> {
	const id = makeId();
	const totalHeader = response.headers.get("content-length");
	const total =
		totalHeader !== null && Number.isFinite(Number(totalHeader))
			? Number(totalHeader)
			: 0;
	const clients = await self.clients.matchAll();
	const post = (data: unknown, transfer?: Transferable[]) => {
		for (let i = 0; i < clients.length; i++) {
			let transferForThisClient = transfer;
			if (transfer) {
				if (i < clients.length - 1) {
					// Clone the buffer for all clients except the last one,
					// because postMessage will detach the original buffer.
					transferForThisClient = transfer.map((t) =>
						t instanceof ArrayBuffer ? (t as ArrayBuffer).slice(0) : t
					);
				} else {
					// Last client gets the original buffer (it will be detached, but we don't need it anymore)
					transferForThisClient = transfer;
				}
			}
			clients[i].postMessage(data, transferForThisClient ?? []);
		}
	};

	pushDiagnostic(`download started: ${filename} (${url})`);
	post({
		$sw$download: {
			id,
			url,
			filename,
			total,
			received: 0,
			done: false,
			aborted: false,
		},
	});

	if (!response.body) {
		post({ $sw$download: { id, done: true, aborted: true } });
		return;
	}

	const reader = response.body.getReader();
	let received = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				received += value.byteLength;
				// Stream readers can hand back SharedArrayBuffer-backed views,
				// which postMessage cannot transfer (DataCloneError). Copy into
				// a fresh, unshared ArrayBuffer first.
				const copy = new Uint8Array(value.byteLength);
				copy.set(value);
				const chunk = copy.buffer;
				post(
					{
						$sw$download: {
							id,
							received,
							total,
							done: false,
							chunk,
						},
					},
					[chunk]
				);
			}
		}
	} catch (e) {
		console.error("[sj-debug] download stream failed:", e);
		post({ $sw$download: { id, done: true, aborted: true } });
		pushDiagnostic(`download aborted: ${filename}`);
		return;
	}

	post({ $sw$download: { id, received, total, done: true } });
	pushDiagnostic(`download complete: ${filename} (${received} bytes)`);
}

class ControllerReference {
	rpc: RpcHelper<SWbound, Controllerbound>;
	inFlight = 0;
	private queue: Array<() => void> = [];
	failures = 0;
	circuitOpenUntil = 0;

	constructor(
		public prefix: string,
		public id: string,
		port: MessagePort
	) {
		this.rpc = new RpcHelper<SWbound, Controllerbound>(
			{
				sendSetCookie: async (args: SWbound["sendSetCookie"][0]) => {
					const { cookies, options } = args;
					const seq = ++cookieSeqCounter;
					await broadcastCookieSync(seq, cookies, options);
				},
				getStats: async () => {
					return [snapshotSwStats(this.inFlight), []];
				},
			},
			"tabchannel-" + id,
			(data, transfer) => {
				port.postMessage(data, transfer);
			}
		);
		port.onmessage = (e: MessageEvent) => {
			this.rpc.recieve(e.data);
		};
		port.onmessageerror = console.error;

		this.rpc.call("ready", undefined);
	}

	/** Acquire a request slot, waiting if the tab is at its in-flight cap. */
	async acquireSlot(isNavigation: boolean): Promise<void> {
		if (isNavigation) return;
		if (this.inFlight < maxInflightPerTab()) return;

		await new Promise<void>((resolve) => {
			this.queue.push(resolve);
		});
	}

	releaseSlot(): void {
		this.inFlight--;
		const next = this.queue.shift();
		if (next) next();
	}

	/** Whether the circuit breaker is currently open (fail fast). */
	isCircuitOpen(): boolean {
		return Date.now() < this.circuitOpenUntil;
	}

	recordFailure(): void {
		this.failures++;
		if (this.failures >= CIRCUIT_BREAKER_FAILURES) {
			this.circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
			this.failures = 0;
			debugLog(
				"circuit breaker opened for tab",
				this.id,
				"until",
				new Date(this.circuitOpenUntil).toISOString()
			);
		}
	}

	recordSuccess(): void {
		this.failures = 0;
	}

	destroy(): void {
		for (const resolve of this.queue) {
			resolve();
		}
		this.queue.length = 0;
	}
}

const tabs: ControllerReference[] = [];

// Frame prefixes running with an isolated cookie jar ("incognito" tabs).
// Their asset cache entries are keyed separately so bytes fetched under a
// normal session can never be served into an isolated tab and vice versa.
const incognitoFramePrefixes = new Set<string>();

addEventListener("message", (e) => {
	if (!e.data) return;
	if (typeof e.data != "object") return;
	if (!e.data.$controller$init) return;
	if (typeof e.data.$controller$init != "object") return;
	const init = e.data.$controller$init;

	const existing = tabs.findIndex((t) => t.id === init.id);
	if (existing !== -1) {
		tabs.splice(existing, 1);
	}
	tabs.push(new ControllerReference(init.prefix, init.id, e.ports[0]));

	// Tell the controller the current cookie sync seq so navigation
	// responses can embed it.
	e.ports[0].postMessage({
		$controller$cookieSyncState: {
			seq: cookieSeqCounter,
		},
	});
});

// Incognito frames announce their prefix (and unannounce on teardown).
addEventListener("message", (e) => {
	if (!e.data?.$sw$incognitoFrame) return;
	const { prefix, remove } = e.data.$sw$incognitoFrame;
	if (!prefix) return;
	if (remove) {
		incognitoFramePrefixes.delete(prefix);
		pushDiagnostic(`incognito frame removed: ${prefix}`);
	} else {
		incognitoFramePrefixes.add(prefix);
		pushDiagnostic(`incognito frame registered: ${prefix}`);
	}
});

// remove a dead tab (called from the controller page on unload)
addEventListener("message", (e) => {
	if (!e.data?.$controller$destroy) return;
	const { id } = e.data.$controller$destroy;
	const idx = tabs.findIndex((t) => t.id === id);
	if (idx === -1) return;
	const [tab] = tabs.splice(idx, 1);
	tab.destroy();
	// evict the tab's assets from the shared store
	for (const [canonicalKey, frames] of sharedAssetStore) {
		frames.delete(tab.prefix);
		if (frames.size === 0) {
			sharedAssetStore.delete(canonicalKey);
		}
	}
	tabAssetIndex.delete(tab.prefix);
	debugLog("tab destroyed", id);
});

export function shouldRoute(event: FetchEvent): boolean {
	const url = new URL(event.request.url);
	const tab = tabs.find((tab) => url.pathname.startsWith(tab.prefix));
	return tab !== undefined;
}

export async function route(event: FetchEvent): Promise<Response> {
	const started = performance.now();
	const request = event.request;
	let bufferedBody: ArrayBuffer | null = null;
	if (request.body && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
		try {
			bufferedBody = await request.clone().arrayBuffer();
		} catch (e) {
			// Fallback if clone fails (e.g. body already used)
			try {
				bufferedBody = await request.arrayBuffer();
			} catch (e2) {
				console.warn("Failed to buffer request body:", e2);
			}
		}
	}
	try {
		const url = new URL(request.url);
		const tab = tabs.find((tab) => url.pathname.startsWith(tab.prefix))!;
		const client = await clients.get(event.clientId);

		const canonicalKey = canonicalKeyFor(tab.prefix, tab.id, url);
		const isNavigation =
			request.destination === "document" ||
			request.destination === "iframe";

		// Ad/tracker blocking: apply before any connection is opened.
		if (isBlocked(url)) {
			swStats.blocked++;
			debugLog("route BLOCKED", request.destination, url.href);
			return blockedResponse(request);
		}

		// Circuit breaker: fail fast while the controller is known-broken.
		if (tab.isCircuitOpen()) {
			debugLog("route circuit-open", url.href);
			return tunnelDownResponse(request);
		}

		// Fast path: serve fresh static assets (images/fonts/media) straight
		// from the shared cache, skipping the controller RPC entirely.
		const cached = await tryServeAssetFromCache(
			request,
			canonicalKey,
			tab.prefix
		);
		if (cached) {
			debugLog(
				"route",
				request.method,
				request.destination,
				url.href,
				`-> cache (${(performance.now() - started).toFixed(1)}ms)`
			);
			return cached;
		}

		// Backpressure gate: wait for a free in-flight slot if the
		// controller's message queue is backed up.
		await tab.acquireSlot(isNavigation);
		tab.inFlight++;

				const rawheaders: RawHeaders = [...request.headers];

		let response: TransferResponse;
		try {
			// Build the transfer list for the safely buffered ArrayBuffer
			let transferList: Transferable[] | undefined = undefined;
			if (bufferedBody) {
				transferList = [bufferedBody];
			}

			response = await withTimeout(
				tab.rpc.call(
					"request",
					{
						rawUrl: request.url,
						rawReferrer: request.referrer,
						destination: request.destination,
						mode: request.mode,
						referrer: request.referrer,
						method: request.method,
						body: bufferedBody, // 🔥 Use the safely buffered ArrayBuffer
						cache: request.cache,
						forceCrossOriginIsolated: false,
						initialHeaders: rawheaders,
						rawClientUrl: client ? client.url : undefined,
						clientId: event.clientId || event.resultingClientId,
					},
					transferList // 🔥 Transfer the ArrayBuffer
				),
				RPC_TIMEOUT_MS
			);
			tab.recordSuccess();
		} catch (e) {
			// Only treat the tunnel as dead when the transport itself died;
			// remote-site failures must not open the circuit breaker.
			if (isTransportDownError(e)) tab.recordFailure();
			tab.releaseSlot();
			console.error("Service Worker RPC error:", e);
			pushDiagnostic(`route-RPC-EXC ${(e as Error)?.message ?? e} for ${url.href}`);
			debugLog("route FAILED", request.url, e);
			return tunnelDownResponse(request);
		} finally {
			tab.releaseSlot();
		}

		const out = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});

		// Download interception: attachment responses can't download inside
		// an iframe, so stream the bytes to the app instead.
		const downloadName = attachmentFilename(out);
		if (downloadName) {
			void forwardDownload(
				request.url,
				downloadName,
				out,
				request.destination
			);
			pushDiagnostic(`attachment intercepted: ${request.url}`);
			return new Response("", { status: 200 });
		}

		// Opportunistically cache static assets for next time.
		void tryStoreAssetInCache(request, out, canonicalKey, tab.prefix);

		debugLog(
			"route",
			request.method,
			request.destination,
			url.href,
			`-> ${response.status} (${(performance.now() - started).toFixed(1)}ms)`
		);

		return out;
	} catch (e) {
		console.error("Service Worker error:", e);
		pushDiagnostic(`route-EXC ${(e as Error)?.message ?? e}`);
		debugLog("route FAILED", request.url, e);
		return new Response(
			"Internal Service Worker Error: " + (e as Error).message,
			{
				status: 500,
			}
		);
	}
}

addEventListener("install", () => {
	self.skipWaiting();
});

addEventListener("activate", (event: ExtendableEvent) => {
	event.waitUntil(clients.claim());
});

addEventListener("fetch", (e: FetchEvent) => {
	e.waitUntil(
		(async () => {
			if (!shouldRoute(e)) return;
			return await route(e);
		})()
	);
});

// the only way to know if a service worker has suddenly died is if this code runs again
// notify all clients to send over their messageports again
setTimeout(async () => {
	console.log("service worker activated, notifying clients to revive");
	for (const client of await clients.matchAll()) {
		client.postMessage({
			$controller$swrevive: {},
		});
	}
	// short delay is apparently needed
}, 100);
