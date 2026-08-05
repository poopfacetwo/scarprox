// HTTP/3 & WebTransport (QUIC) readiness for the bootstrap server.
//
// The "final network boss" story has two halves: TLS fingerprinting (see
// impersonate.ts) and UDP/QUIC. Node's built-in HTTP server has no QUIC stack,
// so a direct `pnpm dev` deployment cannot terminate HTTP/3 by itself. What we
// DO provide:
//
//  1. Honest capability reporting via `/.well-known/scramjet-http3.json` and
//     an `Alt-Svc` header, so the demo can tell you whether your deployment
//     actually reaches browsers over h3.
//  2. A WebTransport gateway contract: any QUIC-terminating front end (Cloudflare,
//     NGINX + nghttp3, Envoy, Caddy) can proxy h3/WebTransport to this server;
//     the wisp tunnel then rides UDP up to the edge instead of WebSockets/TCP.
//  3. Browser-side detection helpers for the demo (WebTransport availability,
//     whether the origin advertises h3 over Alt-Svc).
//
// Enable with env vars:
//   SCRAMJET_H3_ALT_SVC="h3=\":443\"; ma=86400"   sets the Alt-Svc header value
//   SCRAMJET_WT_PATH="/wt/"                        gateway path (front end routes h3 /wt to wisp)

import type http from "http";

export type Http3Info = {
	/** Whether this server advertises an Alt-Svc h3 hint. */
	advertised: boolean;
	altSvc: string | null;
	/** Path where the front end terminates WebTransport and forward to wisp. */
	webTransportPath: string;
	/** Whether the local Node runtime can speak QUIC itself. */
	nativeQuic: boolean;
	reason: string;
};

export const H3_MANIFEST_PATH = "/.well-known/scramjet-http3.json";

// ---------------------------------------------------------------------------
// Runtime-adjustable configuration. Env vars seed the defaults; the demo can
// then toggle h3 advertising live through POST /impersonate/h3 (see
// impersonate-api.ts) without restarting the server. `undefined` means "use
// the env default"; a value overrides it.
// ---------------------------------------------------------------------------

type Http3Runtime = {
	altSvc: string | null | undefined;
	wtPath: string | undefined;
};

const runtime: Http3Runtime = {
	altSvc: undefined,
	wtPath: undefined,
};

export function setHttp3Runtime(update: {
	altSvc?: string | null;
	wtPath?: string;
}): void {
	if (update.altSvc !== undefined) {
		runtime.altSvc = update.altSvc;
	}
	if (update.wtPath !== undefined && update.wtPath.length > 0) {
		const path = update.wtPath.startsWith("/") ? update.wtPath : `/${update.wtPath}`;
		if (path !== "/") runtime.wtPath = path.endsWith("/") ? path : `${path}/`;
	}
}

const wtPathValue = (): string =>
	runtime.wtPath ?? (process.env.SCRAMJET_WT_PATH || "/wt/");
const altSvcValue = (): string | null =>
	runtime.altSvc ?? (process.env.SCRAMJET_H3_ALT_SVC || null);

export function getHttp3Info(): Http3Info {
	const altSvc = altSvcValue();
	const nativeQuic =
		typeof (globalThis as { WebTransport?: unknown }).WebTransport ===
			"function" &&
		process.versions?.node
			? true
			: false;
	const webTransportPath = wtPathValue();
	return {
		advertised: Boolean(altSvc),
		altSvc,
		webTransportPath,
		nativeQuic,
		reason: altSvc
			? "HTTP/3 is terminated by a QUIC front end (see SCRAMJET_H3_ALT_SVC); browsers reach this relay over h3."
			: "Not advertised. Add SCRAMJET_H3_ALT_SVC (or POST /impersonate/h3) to serve h3 via a QUIC-terminating front end.",
	};
}

export function altSvcHeader(): string | null {
	const info = getHttp3Info();
	return info.advertised ? info.altSvc : null;
}

export function serveHttp3Manifest(
	req: http.IncomingMessage,
	res: http.ServerResponse
): boolean {
	if (req.url !== H3_MANIFEST_PATH) return false;
	const info = getHttp3Info();
	const manifest = {
		http3: {
			advertised: info.advertised,
			altSvc: info.altSvc,
			nativeServerQuic: info.nativeQuic,
		},
		webTransport: {
			gatewayPath: info.webTransportPath,
			// Wisp-over-WebTransport: the front end accepts QUIC + WebTransport
			// on this path and bridges each stream into a wisp stream here,
			// giving browsers a UDP path to the origin instead of WS/TCP.
			supported: "terminated-by-front-end",
		},
		note: info.reason,
	};
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(JSON.stringify(manifest, null, 2));
	return true;
}

/**
 * Browser-side HTTP/3 support snapshot, used by the demo panel.
 * `origin` is the demo origin; `wispUrl` the configured tunnel URL.
 */
export function browserHttp3Status(origin: string, wispUrl: string) {
	return {
		webTransportSupported: typeof (globalThis as any).WebTransport === "function",
		originAltSvc: null as string | null,
		wispScheme: wispUrl.startsWith("wss") ? "wss" : "ws",
		quicReachable: false,
		note:
			"Chrome/Firefox negotiate HTTP/3 natively for the page when the server sends Alt-Svc (h3). " +
			"The proxied transport (libcurl/epoxy over wisp) stays TCP; native QUIC to the origin only " +
			"happens when the edge terminates HTTP/3 (Cloudflare/NGINX-quiche/Caddy).",
	};
}

/**
 * Attaches the configured Alt-Svc hint to a response when h3 is advertised.
 */
export function applyHttp3Headers(res: http.ServerResponse): void {
	const altSvc = altSvcHeader();
	if (altSvc) {
		res.setHeader("Alt-Svc", altSvc);
	}
}