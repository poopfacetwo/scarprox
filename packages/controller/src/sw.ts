/// <reference lib="WebWorker" />
/// <reference types="@types/serviceworker" />
import { RpcHelper } from "@mercuryworkshop/rpc";
import type { Controllerbound, SWbound } from "./types";
import type { RawHeaders } from "@mercuryworkshop/proxy-transports";

function makeId(): string {
	return Math.random().toString(36).substring(2, 10);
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
	if (debugEnabled) {
		console.debug("[sj-debug]", ...args);
	}
}

// ---------------------------------------------------------------------------
// Static asset cache. Service-worker `fetch` bypasses the browser's HTTP
// cache, so every image/font/media request pays a full RPC round trip to the
// controller even when the resource never changes. This is a cache-first fast
// path in front of that RPC:
//
//   - Only GET requests for image/font/media destinations are considered.
//   - Entries are keyed by the *full prefixed* request URL, so a response is
//     never served to a different frame's origin than the one it was rewritten
//     for (each Frame has a unique prefix).
//   - A hit is served only while it's fresh per its Cache-Control max-age /
//     Expires; stale entries fall through to the controller.
//   - Misses are stored opportunistically (best effort, never blocks the
//     response) when the response is a 200 with an explicit max-age >= 5min
//     and the body is under 4MB.
// ---------------------------------------------------------------------------
const ASSET_CACHE_NAME = "scramjet-asset-cache-v1";
const ASSET_CACHEABLE_DESTINATIONS = new Set(["image", "font", "media"]);
const MIN_CACHEABLE_MAX_AGE_SECONDS = 300;
const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const CACHED_AT_HEADER = "x-sj-asset-cached-at";

function openAssetCache(): Promise<Cache> {
	return caches.open(ASSET_CACHE_NAME);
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

async function tryServeAssetFromCache(
	request: Request
): Promise<Response | null> {
	if (!isAssetCacheCandidate(request)) return null;
	try {
		const cache = await openAssetCache();
		const stored = await cache.match(request);
		if (!stored) return null;

		const cachedAt = Number(stored.headers.get(CACHED_AT_HEADER) ?? 0);
		const ttl = storedAssetTtl(stored);
		const fresh = cachedAt > 0 && ttl !== null && (Date.now() - cachedAt) / 1000 < ttl;
		if (!fresh) return null;

		debugLog("asset-cache hit", request.url, `ttl=${ttl}s`);
		return stored;
	} catch (e) {
		// Cache API failures must never break the actual request.
		console.error("[sj-debug] asset cache lookup failed:", e);
		return null;
	}
}

async function tryStoreAssetInCache(
	request: Request,
	response: Response
): Promise<void> {
	if (!isAssetCacheCandidate(request)) return;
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
		const cache = await openAssetCache();
		await cache.put(request, toStore);
		debugLog("asset-cache stored", request.url, `${buffered.byteLength} bytes`);
	} catch (e) {
		// best effort only; never let a cache write fail the request
		console.error("[sj-debug] asset cache store failed:", e);
	}
}

const cookieResolvers: Record<string, (value: void) => void> = {};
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

		const resolver = cookieResolvers[done.id];
		if (resolver) {
			resolver();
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
});

class ControllerReference {
	rpc: RpcHelper<SWbound, Controllerbound>;

	constructor(
		public prefix: string,
		public id: string,
		port: MessagePort
	) {
		this.rpc = new RpcHelper(
			{
				sendSetCookie: async ({ cookies, options }) => {
					const clients = await self.clients.matchAll();
					const ids: string[] = [];
					const promises: Promise<string>[] = [];

					// Navigation fetches (document/iframe) deliver cookies via the inject
					// script's embedded cookieJar dump — the destination page doesn't have
					// inject.ts loaded yet to ack, so awaiting would deadlock. Broadcast
					// so any already-loaded clients can update their jars, but don't wait.
					const isNavigation =
						options?.destination === "document" ||
						options?.destination === "iframe";

					for (const client of clients) {
						const id = makeId();
						ids.push(id);
						client.postMessage({
							$controller$setCookie: {
								cookies,
								options,
								id,
							},
						});
						if (!isNavigation) {
							promises.push(
								new Promise<string>((resolve) => {
									// Resolve with the id so we know which client replied.
									cookieResolvers[id] = () => resolve(id);
								})
							);
						}
					}
					// Wait for the first client to acknowledge the cookie sync.
					// Using Promise.any (not Promise.all) so that extra SW clients created by
					// window.open (e.g. test popup windows) don't cause timeouts — only the
					// main controller client needs to respond.
					if (promises.length > 0) {
						let timeoutId: ReturnType<typeof setTimeout> | undefined;
						let responded = false;
						const timeoutPromise = new Promise<void>((resolve) => {
							timeoutId = setTimeout(() => {
								if (!responded) {
									const pending = ids.filter(
										(id) => cookieResolvers[id] !== undefined
									);
									console.error(
										"timed out waiting for set cookie response (deadlock?): " +
											`cookies=${cookies.length} clients=${clients.length} ` +
											`pending=${pending.length}/${ids.length} ` +
											`clientUrls=${clients.map((c) => c.url).join(",")}`
									);
								}
								resolve();
							}, 1000);
						});

						try {
							await Promise.race([
								timeoutPromise,
								Promise.any(promises)
									.then(() => {
										responded = true;
									})
									.catch(() => {}),
							]);
						} finally {
							// Clear the timeout so it doesn't fire spuriously after the
							// race has already been won by Promise.any.
							if (timeoutId !== undefined) clearTimeout(timeoutId);
							// Clean up any pending resolvers so clients that never
							// responded don't leak entries in cookieResolvers.
							for (const id of ids) {
								delete cookieResolvers[id];
							}
						}
					}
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
}

const tabs: ControllerReference[] = [];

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
});

export function shouldRoute(event: FetchEvent): boolean {
	const url = new URL(event.request.url);
	const tab = tabs.find((tab) => url.pathname.startsWith(tab.prefix));
	return tab !== undefined;
}

export async function route(event: FetchEvent): Promise<Response> {
	const started = performance.now();
	const request = event.request;
	try {
		const url = new URL(request.url);
		const tab = tabs.find((tab) => url.pathname.startsWith(tab.prefix))!;
		const client = await clients.get(event.clientId);

		// Fast path: serve fresh static assets (images/fonts/media) straight
		// from the Cache API, skipping the controller RPC entirely.
		const cached = await tryServeAssetFromCache(request);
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

		const rawheaders: RawHeaders = [...request.headers];

		const response = await tab.rpc.call(
			"request",
			{
				rawUrl: request.url,
				rawReferrer: request.referrer,
				destination: request.destination,
				mode: request.mode,
				referrer: request.referrer,
				method: request.method,
				body: request.body,
				cache: request.cache,
				forceCrossOriginIsolated: false,
				initialHeaders: rawheaders,
				rawClientUrl: client ? client.url : undefined,
				clientId: event.clientId || event.resultingClientId,
			},
			request.body instanceof ReadableStream ||
				// @ts-expect-error the types for fetchevent are messed up
				request.body instanceof ArrayBuffer
				? [request.body]
				: undefined
		);

		const out = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});

		// Opportunistically cache static assets for next time.
		void tryStoreAssetInCache(request, out);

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
