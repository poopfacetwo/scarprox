import { ScramjetClient } from "@client/index";
import { Array_from, Object_defineProperty } from "@/shared/snapshot";

// Virtual Service Worker emulation.
//
// Real service workers are the one realm the proxy can't safely hand to a
// proxied page: a registration made on the proxy origin would inherit a scope
// covering every site served by the proxy, and a genuine `install`/`fetch`
// intercept cycle can't be sandboxed. The previous module therefore replaced
// `navigator.serviceWorker` with an inert stub — which breaks PWA-heavy sites
// (Twitter, TikTok, ...) that gate features on `reg.active` being present.
//
// This module instead *emulates* the PWA contract in a disposable sandbox:
//
//	 1. `register(scope, ...)` fetches the site's sw.js and boots it as a
//			standard Web Worker inside a Blob URL (a "shadow worker"), giving it
//			SW-shaped globals (`registration`, `skipWaiting`, `clients`, `caches`,
//			a `fetch` wrapper and an `event.respondWith` FetchEvent shim) via a
//			small bootstrap injected ahead of the site's own source.
//	 2. A `MessageChannel` bridges the two realms. Requests, responses and
//			cache entries cross as serialized `{status,headers,body}` payloads
//			(Request/Response objects aren't structured-cloneable).
//	 3. The page's `fetch()` calls whose URL falls inside the registration
//			scope are dispatched to the shadow worker first; if it calls
//			`respondWith()`, the serialized response is rebuilt in the frame realm
//			and short-circuits the network. Otherwise the normal proxied fetch
//			runs, unchanged (a bounded timeout keeps a broken shadow worker from
//			hanging the page).
//	 4. The shadow worker's `caches` object is proxied to the frame's own
//			(already per-site-namespaced by `caches.ts`) CacheStorage, so storage
//			stays isolated per frame.
//
// The sw.js is intentionally NOT run through the JS rewriter: inside the
// shadow worker every URL is the site's own URL (requests built from
// un-rewritten data, `fetch`/`cache.match` re-written at the bridge), which
// keeps cache keys and `e.request.url` consistent with what the site expects.

type MsgPeer = (
	msg: Record<string, unknown>,
	transfer?: Transferable[],
) => void;

type ShadowRuntime = {
	client: ScramjetClient;
	worker: Worker;
	port: MessagePort;
	scopeURL: string;
	workerReady: boolean;
	sw: VirtualSW;
	reg: VirtualRegistration;
};

type VirtualSW = {
	scriptURL: string;
	state: "installing" | "activated" | "errored";
	mounted: boolean;
	notifyMessage: (data: unknown) => void;
	setMessageListener: (fn: (data: unknown) => void) => void;
};

export type VirtualRegistration = {
	scriptURL: string;
	scope: string;
	active: VirtualSW | null;
	waiting: null;
	installing: null;
	update: () => Promise<void>;
	unregister: () => Promise<boolean>;
	addEventListener: () => void;
	removeEventListener: () => void;
	dispatchEvent: () => boolean;
	navigationPreload: {
		enable: () => Promise<void>;
		disable: () => Promise<void>;
		setHeaderValue: () => Promise<void>;
		getState: () => Promise<{ enabled: boolean; headerValue: string }>;
	};
};

type VirtualContainer = {
	controller: VirtualSW | null;
	ready: Promise<VirtualRegistration>;
	register: (
		scriptURL: string,
		options?: { scope?: string },
	) => Promise<VirtualRegistration>;
	getRegistration: () => Promise<VirtualRegistration | null>;
	getRegistrations: () => Promise<VirtualRegistration[]>;
	startMessages: () => void;
	addEventListener: (type: string, cb: (ev: MessageEvent) => void) => void;
	removeEventListener: (type: string, cb: (ev: MessageEvent) => void) => void;
	dispatchEvent: () => boolean;
	oncontrollerchange: ((ev: MessageEvent) => void) | null;
	onmessage: ((ev: MessageEvent) => void) | null;
	onerror: ((ev: MessageEvent) => void) | null;
	dispatchMessage: (data: unknown) => void;
};

const FETCH_EVENT_TIMEOUT_MS = 8000;

// ---------------------------------------------------------------------------
// Page->shadow request / response serialization helpers (main realm)
// ---------------------------------------------------------------------------

function windowOf(client: ScramjetClient): Window {
	return client.global as unknown as Window;
}

// Resolve a constructor/global from the proxy's native store first (the same
// originals `client.Proxy` stashes), falling back to the live global so this
// module works even when no hook proxied the name.
function nativeGlobal(client: ScramjetClient, name: string): any {
	const stored = client.natives.store[name];
	if (stored !== undefined) return stored;
	return (windowOf(client) as any)[name];
}

function headersToPairs(
	headers:
		HeadersInit | Headers | Iterable<[string, string]> | null | undefined,
): [string, string][] {
	if (!headers) return [];
	const raw = headers as { entries?: () => IterableIterator<[string, string]> };
	if (typeof raw.entries === "function") {
		try {
			return Array_from(raw.entries());
		} catch {}
	}
	if (Array.isArray(headers)) {
		return (headers as [string, string][]).map((p) => [
			String(p[0]),
			String(p[1] ?? ""),
		]);
	}
	if (typeof headers === "object") {
		const out: [string, string][] = [];
		for (const key of Object.keys(headers as Record<string, unknown>)) {
			const value = (headers as Record<string, unknown>)[key];
			if (value == null) continue;
			if (Array.isArray(value)) {
				for (const v of value) out.push([key, String(v)]);
			} else {
				out.push([key, String(value)]);
			}
		}
		return out;
	}
	return [];
}

type SerializedRequest = {
	method: string;
	url: string;
	headers: [string, string][];
	mode?: string;
	credentials?: string;
	cache?: string;
	redirect?: string;
};

type SerializedResponse = {
	status: number;
	statusText: string;
	ok: boolean;
	url: string;
	headers: [string, string][];
	body: ArrayBuffer | null;
};

function serializePageRequest(
	client: ScramjetClient,
	input: unknown,
	init: RequestInit | undefined,
): SerializedRequest | null {
	const isRequest = client.box.instanceof(input, "Request");
	let method: string;
	let url: string;
	let headers: [string, string][];
	let mode: string | undefined;
	let credentials: string | undefined;
	let cache: string | undefined;
	let redirect: string | undefined;

	if (isRequest) {
		const req = input as Request;
		method = req.method;
		url = client.unrewriteUrl(req.url);
		headers = Array_from(req.headers.entries());
		mode = req.mode;
		credentials = req.credentials;
		cache = req.cache;
		redirect = req.redirect;
	} else {
		method = init?.method ? String(init.method).toUpperCase() : "GET";
		if (init?.body != null) return null;
		let raw: string;
		try {
			raw = input instanceof URL ? input.href : String(input);
		} catch {
			raw = String(input);
		}
		let base: string;
		try {
			base = String(client.url);
		} catch {
			base = "";
		}
		try {
			const resolved = new URL(raw, base || undefined);
			url = client.unrewriteUrl(resolved.href);
		} catch {
			return null;
		}
		try {
			headers = headersToPairs(init?.headers);
		} catch {
			headers = [];
		}
		mode = init?.mode;
		credentials = init?.credentials;
		cache = init?.cache;
		redirect = init?.redirect;
	}

	if (method !== "GET" && method !== "HEAD") return null;
	if (isRequest && (input as Request).bodyUsed) return null;
	return { method, url, headers, mode, credentials, cache, redirect };
}

async function readResponse(res: Response): Promise<SerializedResponse> {
	let body: ArrayBuffer | null = null;
	try {
		body = await res.clone().arrayBuffer();
	} catch {
		body = null;
	}
	return {
		status: res.status,
		statusText: res.statusText,
		ok: res.ok,
		url: res.url || "",
		headers: headersToPairs(res.headers),
		body,
	};
}

function rebuildResponse(
	client: ScramjetClient,
	data: SerializedResponse,
): Response {
	const status = data.status || 200;
	const statusText = data.statusText || "";
	const NativeResponse = nativeGlobal(client, "Response");
	const resp = new NativeResponse(data.body, {
		status,
		statusText,
		headers: data.headers ?? [],
	});
	return resp;
}

// ---------------------------------------------------------------------------
// Shadow worker bootstrap. Evaluated inside the Blob worker ahead of the
// site's sw.js; provides SW-shaped globals and bridges everything through the
// MessagePort to /virtual-sw/ helpers on the main side.
// ---------------------------------------------------------------------------
const SHIM_SOURCE = `
"use strict";
(function () {
	var self_ = self;
	var REAL_ADD = self_.addEventListener.bind(self_);
	var REAL_REMOVE = self_.removeEventListener.bind(self_);
	var bridgePort = null;
	var bridgeReadyResolve = null;
	var bridgeReady = new Promise(function (resolve) { bridgeReadyResolve = resolve; });
	var handlers = { fetch: [], install: [], activate: [], message: [] };
	var waitUntilPromises = [];
	var pending = {};
	var uid = 0;

	function nextId() {
		uid = (uid + 1) >>> 0;
		return uid + "_" + Math.random().toString(36).slice(2);
	}

	self_.addEventListener = function (type, cb, opts) {
		if (type === "fetch" || type === "install" || type === "activate" || type === "message") {
			if (!handlers[type]) handlers[type] = [];
			handlers[type].push(cb);
			return;
		}
		return REAL_ADD(type, cb, opts);
	};
	self_.removeEventListener = function (type, cb) {
		var arr = handlers[type];
		if (arr) {
			var i = arr.indexOf(cb);
			if (i >= 0) arr.splice(i, 1);
		}
		return REAL_REMOVE(type, cb);
	};

	function sendToMain(msg) {
		bridgeReady.then(function () {
			try { bridgePort.postMessage(msg); } catch (e) {}
		});
	}

	function reply(id, extra) {
		var msg = { type: "r", id: id };
		if (extra) {
			for (var k in extra) msg[k] = extra[k];
		}
		sendToMain(msg);
	}

	function request(msg) {
		return bridgeReady.then(function () {
			return new Promise(function (resolve, reject) {
				msg.id = nextId();
				var timer = setTimeout(function () {
					delete pending[msg.id];
					reject(new Error("virtual sw bridge timeout"));
				}, 30000);
				pending[msg.id] = { resolve: resolve, reject: reject, timer: timer };
				try { bridgePort.postMessage(msg); } catch (e) {
					clearTimeout(timer);
					delete pending[msg.id];
					reject(e);
				}
			});
		});
	}

	// ---- SW-scope polyfills ----
	self_.skipWaiting = function () {};
	self_.clients = {
		claim: function () { return Promise.resolve(); },
		get: function () { return Promise.resolve(null); },
		matchAll: function () { return Promise.resolve([]); },
		openWindow: function () { return Promise.resolve(null); },
		getWindowClient: function () { return Promise.resolve(null); },
	};
	self_.postMessage = function (message) {
		sendToMain({ type: "sw-message", data: message });
	};

	var registrationShim = {
		scope: "/",
		scopeURL: "/",
		active: null,
		waiting: null,
		installing: null,
		update: function () { return Promise.resolve(); },
		unregister: function () { return Promise.resolve(true); },
		navigationPreload: {
			enable: function () { return Promise.resolve(); },
			disable: function () { return Promise.resolve(); },
			setHeaderValue: function () { return Promise.resolve(); },
			getState: function () { return Promise.resolve({ enabled: false, headerValue: "" }); },
		},
	};
	self_.registration = registrationShim;
	Object.defineProperty(self_, "registration", {
		value: registrationShim,
		configurable: true,
		enumerable: true,
		writable: true,
	});

	// keep the shadow alive if the sw.js importScripts site-relative paths
	var realImportScripts = self_.importScripts;
	self_.importScripts = function () {
		try { return realImportScripts.apply(self_, arguments); } catch (e) { /* ignore */ }
	};

	// ---- request/response serialization ----
	function headersToPairs(headers) {
		var out = [];
		try {
			(headers || []).forEach(function (v, k) { out.push([String(k), String(v)]); });
		} catch (e) {}
		return out;
	}

	function serializeRequest(req) {
		var pairs = headersToPairs(req.headers);
		var base = { method: req.method, url: req.url, headers: pairs, mode: req.mode || "cors", credentials: req.credentials, cache: req.cache, redirect: req.redirect, integrity: req.integrity || "", body: null };
		var hasBody = !!req.body && !req.bodyUsed && req.method !== "GET" && req.method !== "HEAD";
		if (!hasBody) return Promise.resolve(base);
		return req.clone().arrayBuffer().then(function (buf) {
			base.body = buf;
			return base;
		});
	}

	function serializeResponse(res) {
		return res.clone().arrayBuffer().then(function (buf) {
			return { status: res.status, statusText: res.statusText, ok: res.ok, url: res.url, headers: headersToPairs(res.headers), body: buf, redirected: res.redirected };
		}).catch(function () {
			return { status: res.status || 200, statusText: res.statusText, ok: res.ok, url: res.url, headers: headersToPairs(res.headers), body: null, redirected: res.redirected };
		});
	}

	function makeResponse(data) {
		if (!data) return new Response(null, { status: 204 });
		var status = data.status || 200;
		if (status === 0) status = 200;
		return new Response(data.body === undefined ? null : data.body, { status: status, statusText: data.statusText || "", headers: data.headers || [] });
	}

	// ---- bridged fetch ----
	self_.fetch = function (input, init) {
		var req;
		try { req = input instanceof Request ? input : new Request(input, init); } catch (e) { return Promise.reject(e); }
		return serializeRequest(req).then(function (rd) {
			return request({ type: "fetch", req: rd });
		}).then(function (m) {
			if (!m.resp) throw new Error("bridge fetch returned no response");
			return makeResponse(m.resp);
		}).then(null, function (err) {
			// sites often do fetch(...) and expect the network path to keep
			// working; a bridge error surfaces as a rejected fetch.
			throw err;
		});
	};

	// ---- bridged caches ----
	var cacheHandles = {};

	function makeCacheHandle(hid) {
		return {
			put: function (req, res) {
				return Promise.all([serializeRequest(req), serializeResponse(res)]).then(function (pair) {
					return request({ type: "cache-put", hid: hid, req: pair[0], resp: pair[1] });
				}).then(function () {});
			},
			match: function (req, opts) {
				return serializeRequest(req).then(function (rd) {
					return request({ type: "cache-match", hid: hid, req: rd, opts: opts || {} });
				}).then(function (m) { return m.resp ? makeResponse(m.resp) : null; });
			},
			matchAll: function (req, opts) {
				return serializeRequest(req).then(function (rd) {
					return request({ type: "cache-matchall", hid: hid, req: rd, opts: opts || {} });
				}).then(function (m) {
					return (m.resps || []).map(function (r) { return makeResponse(r); });
				});
			},
			delete: function (req, opts) {
				return serializeRequest(req).then(function (rd) {
					return request({ type: "cache-delete", hid: hid, req: rd, opts: opts || {} });
				}).then(function (m) { return !!m.ok; });
			},
			keys: function () {
				return request({ type: "cache-keys", hid: hid }).then(function (m) {
					return (m.keys || []).map(function (d) {
						return new Request(d.url, { method: d.method || "GET", headers: d.headers || [] });
					});
				});
			},
			add: function (input) {
				return self_.fetch(input).then(function (res) {
					if (!res.ok) throw new TypeError("cache add failed");
					var req = input instanceof Request ? input : new Request(input);
					return this.put(req, res);
				}.bind(this));
			},
			addAll: function (reqs) {
				var h = this;
				return Promise.all(Array.prototype.map.call(reqs, function (r) { return h.add(r); })).then(function () {});
			},
		};
	}

	self_.caches = {
		open: function (name) {
			return request({ type: "cache-open", name: String(name) }).then(function (m) {
				var h = makeCacheHandle(m.handleId);
				cacheHandles[m.handleId] = h;
				return h;
			});
		},
		has: function (name) {
			return request({ type: "cache-has", name: String(name) }).then(function (m) { return !!m.ok; });
		},
		keys: function () {
			return request({ type: "cache-keys-storage" }).then(function (m) { return m.names || []; });
		},
		delete: function (name) {
			return request({ type: "cache-delete-storage", name: String(name) }).then(function (m) { return !!m.ok; });
		},
		match: function (req, opts) {
			return serializeRequest(req).then(function (rd) {
				return request({ type: "caches-match", req: rd, opts: opts || {} });
			}).then(function (m) { return m.resp ? makeResponse(m.resp) : null; });
		},
	};

	// ---- fetch event + lifecycle dispatch ----
	function dispatchFetchEvent(data) {
		var req;
		try {
			req = new Request(data.url, { method: data.method || "GET", headers: data.headers || [], mode: data.mode, credentials: data.credentials, cache: data.cache });
		} catch (e) {
			reply(data.id, { ok: true, resp: null });
			return;
		}
		var responded = false;
		var respondedPromise = null;
		var ev = {
			type: "fetch",
			request: req,
			respondWith: function (p) { responded = true; respondedPromise = Promise.resolve(p); },
			waitUntil: function (p) { waitUntilPromises.push(Promise.resolve(p)); },
			isTrusted: true,
			clientId: data.clientId || "",
			resultType: "basic",
		};
		var list = handlers.fetch || [];
		for (var i = 0; i < list.length; i++) {
			try { list[i](ev); } catch (e) {}
			if (responded) break;
		}
		if (!responded) {
			reply(data.id, { ok: true, resp: null });
			return;
		}
		respondedPromise.then(function (res) {
			return serializeResponse(res);
		}).then(function (sd) {
			reply(data.id, { ok: true, resp: sd });
		}).catch(function (err) {
			reply(data.id, { ok: false, resp: null, error: String(err && err.message || err) });
		});
	}

	function dispatchLifecycle(type, id) {
		var ev = { type: type, waitUntil: function (p) { waitUntilPromises.push(Promise.resolve(p)); } };
		var list = handlers[type] || [];
		for (var i = 0; i < list.length; i++) {
			try { list[i](ev); } catch (e) {}
		}
		Promise.all(waitUntilPromises).then(function () {
			waitUntilPromises.length = 0;
			reply(id, { ok: true });
		});
	}

	function portOnMessage(ev) {
		var m = ev.data || {};
		if (m.type === "r" && m.id && pending[m.id]) {
			var p = pending[m.id];
			clearTimeout(p.timer);
			delete pending[m.id];
			if (m.ok) p.resolve(m);
			else p.reject(new Error(m.error || "virtual sw bridge error"));
			return;
		}
		if (m.type === "fetch-event") { dispatchFetchEvent(m); return; }
		if (m.type === "lifecycle") { dispatchLifecycle(m.lifecycle, m.id); return; }
		if (m.type === "page-message") {
			try {
				self_.dispatchEvent(new MessageEvent("message", { data: m.data }));
			} catch (e) {}
			return;
		}
	}

	function initHandler(e) {
		var d = e.data || {};
		if (d.type !== "init" || !d.port) return;
		bridgePort = d.port;
		registrationShim.scope = d.scope || "/";
		registrationShim.scopeURL = d.scope || "/";
		bridgePort.onmessage = portOnMessage;
		bridgeReadyResolve();
		bridgePort.postMessage({ type: "ready" });
	}
	handlers.message.push(initHandler);
	REAL_ADD("message", function (e) {
		var arr = handlers.message.slice();
		for (var i = 0; i < arr.length; i++) {
			try { arr[i](e); } catch (err) {}
		}
	});
})();
`;

// ---------------------------------------------------------------------------
// Bridge state (single active registration per frame)
// ---------------------------------------------------------------------------

let activeRuntime: ShadowRuntime | null = null;
let activeRegistration: VirtualRegistration | null = null;
let activeContainer: VirtualContainer | null = null;
let activeController: VirtualSW | null = null;

const pendingMain: Record<
	number,
	{
		resolve: (d: any) => void;
		reject: (e: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	}
> = {};
let nextOpId = 1;
const cacheInstances: Record<number, { inst: Cache }> = {};
let nextCacheId = 1;

function postToWorker(rt: ShadowRuntime, msg: Record<string, unknown>): void {
	try {
		rt.port.postMessage(msg);
	} catch {}
}

function sendMainOp(
	rt: ShadowRuntime,
	msg: Record<string, unknown>,
): Promise<Record<string, any>> {
	return new Promise((resolve, reject) => {
		const id = nextOpId++;
		msg.id = id;
		const timer = setTimeout(() => {
			delete pendingMain[id];
			reject(new Error("virtual sw main op timeout"));
		}, 30000);
		pendingMain[id] = { resolve, reject, timer };
		postToWorker(rt, msg);
	});
}

function replyOp(
	rt: ShadowRuntime,
	d: Record<string, any>,
	promise: Promise<Record<string, unknown>>,
): void {
	promise
		.then((extra) => {
			postToWorker(rt, { type: "r", id: d.id, ok: true, ...extra });
		})
		.catch((err) => {
			postToWorker(rt, {
				type: "r",
				id: d.id,
				ok: false,
				error: String(err instanceof Error ? err.message : err),
			});
		});
}

function getCacheStorage(self: Window): CacheStorage | undefined {
	return (self as unknown as { caches?: CacheStorage }).caches;
}

// ---------------------------------------------------------------------------
// Main-side bridge operation handlers
// ---------------------------------------------------------------------------

async function handleBridgeFetch(
	rt: ShadowRuntime,
	d: Record<string, any>,
): Promise<void> {
	const client = rt.client;
	const nativeFetch = client.natives.store["fetch"] ?? windowOf(client).fetch;
	try {
		const url = client.rewriteUrl(String(d.req.url), {
			mode: d.req.mode,
			credentials: d.req.credentials === "include" ? "include" : undefined,
		});
		const init: RequestInit = {};
		if (d.req.method && d.req.method !== "GET") init.method = d.req.method;
		if (d.req.headers && d.req.headers.length) init.headers = d.req.headers;
		if (d.req.body && d.req.method !== "GET" && d.req.method !== "HEAD")
			init.body = d.req.body;
		const res = await nativeFetch.call(windowOf(client), url, init);
		const data = await readResponse(res);
		postToWorker(rt, { type: "r", id: d.id, ok: true, resp: data });
	} catch (err) {
		postToWorker(rt, {
			type: "r",
			id: d.id,
			ok: false,
			error: String(err instanceof Error ? err.message : err),
		});
	}
}

function openNamespacedCache(rt: ShadowRuntime, name: string): Promise<Cache> {
	const self = windowOf(rt.client);
	const store = getCacheStorage(self);
	if (!store)
		return Promise.reject(
			new Error("CacheStorage unavailable in this context"),
		);
	return Promise.resolve(store.open(String(name)));
}

// ---------------------------------------------------------------------------
// Routing of worker -> main messages
// ---------------------------------------------------------------------------

function onPortMessage(rt: ShadowRuntime, ev: MessageEvent): void {
	const d = (ev.data || {}) as Record<string, any>;
	switch (d.type) {
		case "r": {
			const p = pendingMain[Number(d.id)];
			if (p) {
				clearTimeout(p.timer);
				delete pendingMain[Number(d.id)];
				if (d.ok) p.resolve(d);
				else p.reject(new Error(String(d.error || "virtual sw error")));
			}
			break;
		}
		case "ready":
			rt.workerReady = true;
			rt.sw.state = "installing";
			void bootShadow(rt);
			break;
		case "fetch":
			void handleBridgeFetch(rt, d);
			break;
		case "cache-open":
			void replyOp(
				rt,
				d,
				openNamespacedCache(rt, d.name).then((inst) => {
					const id = nextCacheId++;
					cacheInstances[id] = { inst };
					return { handleId: id };
				}),
			);
			break;
		case "cache-has":
			void replyOp(
				rt,
				d,
				Promise.resolve(getCacheStorage(windowOf(rt.client))).then(
					async (store) => {
						if (!store) return { ok: false };
						return { ok: await store.has(String(d.name)) };
					},
				),
			);
			break;
		case "cache-keys-storage":
			void replyOp(
				rt,
				d,
				Promise.resolve(getCacheStorage(windowOf(rt.client))).then(
					async (store) => {
						if (!store) return { names: [] };
						return { names: await store.keys() };
					},
				),
			);
			break;
		case "cache-delete-storage":
			void replyOp(
				rt,
				d,
				Promise.resolve(getCacheStorage(windowOf(rt.client))).then(
					async (store) => {
						if (!store) return { ok: false };
						return { ok: await store.delete(String(d.name)) };
					},
				),
			);
			break;
		case "cache-match":
			void replyOp(rt, d, matchCacheOp(rt, d, false));
			break;
		case "cache-matchall":
			void replyOp(rt, d, matchCacheOp(rt, d, true));
			break;
		case "cache-delete":
			void replyOp(
				rt,
				d,
				(async () => {
					const cache = cacheInstances[Number(d.hid)]?.inst;
					if (!cache) throw new Error("unknown cache handle");
					const url = rt.client.rewriteUrl(String(d.req.url));
					return { ok: await cache.delete(url, d.opts || {}) };
				})(),
			);
			break;
		case "cache-put":
			void replyOp(
				rt,
				d,
				(async () => {
					const cache = cacheInstances[Number(d.hid)]?.inst;
					if (!cache) throw new Error("unknown cache handle");
					const url = rt.client.rewriteUrl(String(d.req.url));
					const NativeResponse = nativeGlobal(rt.client, "Response");
					const resp = new NativeResponse(d.resp.body, {
						status: d.resp.status || 200,
						statusText: d.resp.statusText || "",
						headers: headersToPairs(d.resp.headers),
					});
					await cache.put(url, resp);
					return {};
				})(),
			);
			break;
		case "cache-keys":
			void replyOp(
				rt,
				d,
				(async () => {
					const cache = cacheInstances[Number(d.hid)]?.inst;
					if (!cache) throw new Error("unknown cache handle");
					const keys = await cache.keys();
					return {
						keys: keys.map((k) => ({
							url: rt.client.unrewriteUrl(k.url),
							method: k.method,
							headers: headersToPairs(k.headers),
						})),
					};
				})(),
			);
			break;
		case "caches-match":
			void replyOp(rt, d, matchCacheStorageOp(rt, d));
			break;
		case "sw-message":
			rt.sw.notifyMessage(d.data);
			break;
	}
}

async function matchCacheOp(
	rt: ShadowRuntime,
	d: Record<string, any>,
	all: boolean,
): Promise<Record<string, unknown>> {
	const cache = cacheInstances[Number(d.hid)]?.inst;
	if (!cache) throw new Error("unknown cache handle");
	const url = rt.client.rewriteUrl(String(d.req.url));
	if (all) {
		const resps = await cache.matchAll(url, d.opts || {});
		const out: SerializedResponse[] = [];
		for (const r of resps) out.push(await readResponse(r));
		return { resps: out };
	}
	const res = await cache.match(url, d.opts || {});
	return { resp: res ? await readResponse(res) : null };
}

async function matchCacheStorageOp(
	rt: ShadowRuntime,
	d: Record<string, any>,
): Promise<Record<string, unknown>> {
	const store = getCacheStorage(windowOf(rt.client));
	if (!store) throw new Error("CacheStorage unavailable");
	const url = rt.client.rewriteUrl(String(d.req.url));
	const res = await store.match(url, d.opts || {});
	return { resp: res ? await readResponse(res) : null };
}

// ---------------------------------------------------------------------------
// Lifecycle + activation
// ---------------------------------------------------------------------------

async function bootShadow(rt: ShadowRuntime): Promise<void> {
	try {
		await sendMainOp(rt, { type: "lifecycle", lifecycle: "install" });
	} catch {}
	try {
		await sendMainOp(rt, { type: "lifecycle", lifecycle: "activate" });
	} catch {}
	activate(rt.sw);
}

let readyResolve: ((reg: VirtualRegistration) => void) | null = null;

function resolveReady(): void {
	if (readyResolve && activeRegistration) {
		readyResolve(activeRegistration);
		readyResolve = null;
	}
}

function activate(sw: VirtualSW): void {
	if (sw.state === "activated") return;
	sw.state = "activated";
	activeController = sw;
	if (activeRegistration) activeRegistration.active = sw;
	if (activeContainer) {
		activeContainer.controller = sw;
		sw.setMessageListener((data) => activeContainer.dispatchMessage(data));
		try {
			activeContainer.oncontrollerchange?.({
				type: "controllerchange",
			} as MessageEvent);
		} catch {}
		resolveReady();
	}
}

// ---------------------------------------------------------------------------
// Public pieces: container, registration, worker spawn, fetch interception
// ---------------------------------------------------------------------------

function makeVirtualSW(client: ScramjetClient, scriptURL: string): VirtualSW {
	let notify: (data: unknown) => void = () => {};
	const sw: VirtualSW = {
		scriptURL,
		state: "installing",
		mounted: false,
		notifyMessage: (data) => notify(data),
		setMessageListener: (fn) => {
			notify = fn;
		},
	};
	return sw;
}

function makeRegistration(
	client: ScramjetClient,
	scriptURL: string,
	scope: string,
	sw: VirtualSW,
): VirtualRegistration {
	const reg: VirtualRegistration = {
		scriptURL,
		scope,
		active: sw,
		waiting: null,
		installing: null,
		update: () => Promise.resolve(),
		unregister: () => {
			activeRegistration = null;
			activeRuntime = null;
			activeController = null;
			sw.state = "installing";
			return Promise.resolve(true);
		},
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => false,
		navigationPreload: {
			enable: () => Promise.resolve(),
			disable: () => Promise.resolve(),
			setHeaderValue: () => Promise.resolve(),
			getState: () => Promise.resolve({ enabled: false, headerValue: "" }),
		},
	};
	return reg;
}

function unrewriteRegistrationUrl(
	client: ScramjetClient,
	scriptURL: string,
): string {
	let resolved: string;
	try {
		const base = String(client.url);
		resolved = new URL(String(scriptURL), base || undefined).href;
	} catch {
		try {
			resolved = new URL(String(scriptURL)).href;
		} catch {
			return client.unrewriteUrl(String(scriptURL));
		}
	}
	return client.unrewriteUrl(resolved);
}

function resolveScopeUrl(
	client: ScramjetClient,
	siteURL: string,
	scope: string | undefined,
): string {
	if (scope) {
		try {
			const resolved = new URL(String(scope), String(client.url) || undefined)
				.href;
			return client.unrewriteUrl(resolved);
		} catch {}
	}
	try {
		const u = new URL(siteURL.replace(/[?#].*$/, ""));
		if (!u.pathname.endsWith("/")) {
			const idx = u.pathname.lastIndexOf("/");
			if (idx <= 0) u.pathname = "/";
			else u.pathname = u.pathname.slice(0, idx + 1);
		}
		return u.href;
	} catch {
		return siteURL;
	}
}

function scopeCovers(scopeURL: string, requestURL: string): boolean {
	try {
		const scope = new URL(scopeURL);
		const req = new URL(requestURL);
		if (req.origin !== scope.origin) return false;
		return req.pathname.startsWith(scope.pathname);
	} catch {
		return false;
	}
}

async function fetchShadowSource(
	client: ScramjetClient,
	siteURL: string,
): Promise<string> {
	const nativeFetch = client.natives.store["fetch"] ?? windowOf(client).fetch;
	try {
		const url = client.rewriteUrl(siteURL, {
			mode: "cors",
			credentials: "include",
		});
		const res = await nativeFetch.call(windowOf(client), url);
		if (!res || !res.ok) return "";
		return await res.text();
	} catch {
		return "";
	}
}

function spawnShadow(
	client: ScramjetClient,
	scope: string,
	sw: VirtualSW,
	reg: VirtualRegistration,
	source: string,
): void {
	let worker: Worker;
	let objectURL: string;
	try {
		const NativeBlob = nativeGlobal(client, "Blob");
		const blob = new NativeBlob([SHIM_SOURCE, "\n;\n", source], {
			type: "text/javascript",
		});
		objectURL = nativeGlobal(client, "URL.createObjectURL")(blob);
		const NativeWorker = nativeGlobal(client, "Worker");
		worker = new NativeWorker(objectURL, { name: "flopy-virtual-sw" });
	} catch (e) {
		activate(sw);
		return;
	}
	const NativeMessageChannel = nativeGlobal(client, "MessageChannel");
	const channel = new NativeMessageChannel();
	const port = channel.port1;
	const rt: ShadowRuntime = {
		client,
		worker,
		port,
		scopeURL: scope,
		workerReady: false,
		sw,
		reg,
	};
	port.onmessage = (ev) => onPortMessage(rt, ev);
	activeRuntime = rt;
	worker.onerror = () => {
		sw.state = "errored";
	};
	worker.postMessage({ type: "init", port: channel.port2, scope }, [
		channel.port2,
	]);
}

async function registerVirtualSW(
	client: ScramjetClient,
	scriptURL: string,
	options: { scope?: string } | undefined,
): Promise<VirtualRegistration> {
	if (
		activeRegistration &&
		activeRegistration.scriptURL === unrewriteRegistrationUrl(client, scriptURL)
	) {
		return activeRegistration;
	}
	const siteURL = unrewriteRegistrationUrl(client, scriptURL);
	const scope = resolveScopeUrl(client, siteURL, options?.scope);
	const source = await fetchShadowSource(client, siteURL);
	const sw = makeVirtualSW(client, siteURL);
	const reg = makeRegistration(client, siteURL, scope, sw);
	activeRegistration = reg;

	if (source.length > 0) {
		spawnShadow(client, scope, sw, reg, source);
	} else {
		activate(sw);
	}
	// The site usually gates "ready" (and further logic) on the registration
	// being activated; resolve once control is actually in place, else asap.
	if (sw.state === "activated") {
		resolveReady();
	}
	return reg;
}

function makeContainer(client: ScramjetClient): VirtualContainer {
	const messageListeners: Array<(e: MessageEvent) => void> = [];
	const container: VirtualContainer = {
		controller: null,
		ready: new Promise<VirtualRegistration>((resolve) => {
			readyResolve = resolve;
		}),
		register: (scriptURL, opts) => registerVirtualSW(client, scriptURL, opts),
		getRegistration: async () => activeRegistration,
		getRegistrations: async () =>
			activeRegistration ? [activeRegistration] : [],
		startMessages: () => {},
		addEventListener: (type, cb) => {
			if (type === "message") messageListeners.push(cb);
		},
		removeEventListener: (type, cb) => {
			if (type === "message") {
				const i = messageListeners.indexOf(cb);
				if (i >= 0) messageListeners.splice(i, 1);
			}
		},
		dispatchEvent: () => false,
		oncontrollerchange: null,
		onmessage: null,
		onerror: null,
		dispatchMessage: (data: unknown) => {
			const NativeMessageEvent = nativeGlobal(client, "MessageEvent");
			const ev = new NativeMessageEvent("message", { data });
			for (const fn of messageListeners.slice()) {
				try {
					fn(ev);
				} catch {}
			}
			if (typeof container.onmessage === "function") {
				try {
					container.onmessage(ev);
				} catch {}
			}
		},
	};
	return container;
}

// ---------------------------------------------------------------------------
// Install / fetch interception entry points
// ---------------------------------------------------------------------------

export function installVirtualServiceWorker(
	client: ScramjetClient,
	self: typeof globalThis,
): void {
	if (
		(self as unknown as { $scramjet$virtualSWHooked?: boolean })
			.$scramjet$virtualSWHooked
	)
		return;
	(
		self as unknown as { $scramjet$virtualSWHooked?: boolean }
	).$scramjet$virtualSWHooked = true;
	const container = makeContainer(client);
	activeContainer = container;
	Object_defineProperty(
		self.Navigator?.prototype ?? self.navigator,
		"serviceWorker",
		{
			configurable: true,
			enumerable: true,
			writable: true,
			value: container,
		},
	);
}

export function attemptVirtualFetch(
	client: ScramjetClient,
	input: unknown,
	init: RequestInit | undefined,
): Promise<Response> | null {
	const rt = activeRuntime;
	if (!rt || !rt.workerReady) return null;
	if (!activeController || activeController.state !== "activated") return null;
	const data = serializePageRequest(client, input, init);
	if (!data) return null;
	if (!scopeCovers(rt.scopeURL, data.url)) return null;

	return new Promise<Response>((resolve, reject) => {
		const id = nextOpId++;
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			delete pendingMain[id];
			void performNativePageFetch(client, input, init).then(resolve, reject);
		}, FETCH_EVENT_TIMEOUT_MS);
		pendingMain[id] = {
			resolve: (d) => {
				settled = true;
				clearTimeout(timer);
				if (d.resp) {
					resolve(rebuildResponse(client, d.resp as SerializedResponse));
				} else {
					void performNativePageFetch(client, input, init).then(
						resolve,
						reject,
					);
				}
			},
			reject: (err) => {
				settled = true;
				clearTimeout(timer);
				void performNativePageFetch(client, input, init)
					.then(resolve, reject)
					.catch(reject);
			},
			timer,
		};
		postToWorker(rt, { type: "fetch-event", id, req: data });
	});
}

async function performNativePageFetch(
	client: ScramjetClient,
	input: unknown,
	init: RequestInit | undefined,
): Promise<Response> {
	const nativeFetch = client.natives.store["fetch"] ?? windowOf(client).fetch;
	if (client.box.instanceof(input, "Request")) {
		return nativeFetch.call(windowOf(client), input, init);
	}
	const url = String(input);
	const rewritten = client.rewriteUrl(url, {
		mode: init?.mode ?? "cors",
		credentials: init?.credentials === "include" ? "include" : undefined,
	});
	return nativeFetch.call(windowOf(client), rewritten, init);
}
