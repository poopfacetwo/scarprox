import type http from "node:http";
import { getHttp3Info } from "./webtransport.js";

export type TransportProbeResult = {
	kind: string;
	label: string;
	latencyMs: number;
};

export const TRANSPORT_PRIORITY = [
	{ kind: "webtransport", label: "WebTransport (QUIC)", priority: 10 },
	{ kind: "impersonate-wasm", label: "Impersonate (BoringSSL)", priority: 20 },
	{ kind: "epoxy", label: "Epoxy", priority: 30 },
	{ kind: "libcurl", label: "Libcurl", priority: 40 },
	{ kind: "webrtc-bridge", label: "WebRTC bridge (P2P)", priority: 50 },
] as const;

export type TransportPriorityEntry = typeof TRANSPORT_PRIORITY[number];

interface ProbeCache {
	result: TransportProbeResult | null;
	checkedAt: number;
}

const cache = new Map<string, ProbeCache>();
const CACHE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;

function isCacheValid(key: string): boolean {
	const entry = cache.get(key);
	if (!entry) return false;
	return Date.now() - entry.checkedAt < CACHE_TTL_MS;
}

async function probeTransport(
	wispUrl: string,
	timeoutMs: number
): Promise<boolean> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const res = await fetch(wispUrl, {
			method: "HEAD",
			signal: controller.signal,
		});
		clearTimeout(timeout);
		return res.ok;
	} catch {
		clearTimeout(timeout);
		return false;
	}
}

async function probeWebTransport(
	wispUrl: string,
	timeoutMs: number
): Promise<boolean> {
	const info = getHttp3Info();
	if (!info.advertised && !info.nativeQuic) return false;
	return probeTransport(wispUrl, timeoutMs);
}

async function probeImpersonateWasm(
	_wispUrl: string,
	timeoutMs: number
): Promise<boolean> {
	try {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), timeoutMs);
		const res = await fetch("/clients/libcurl-client.js", {
			method: "HEAD",
			signal: controller.signal,
		});
		clearTimeout(timeout);
		return res.ok;
	} catch {
		return false;
	}
}

async function probeWebrtcBridge(
	_wispUrl: string,
	_timeoutMs: number
): Promise<boolean> {
	return typeof globalThis.RTCPeerConnection === "function";
}

const PROBES: Record<
	string,
	(wispUrl: string, timeoutMs: number) => Promise<boolean>
> = {
	webtransport: probeWebTransport,
	"impersonate-wasm": probeImpersonateWasm,
	epoxy: probeTransport,
	libcurl: probeTransport,
	"webrtc-bridge": probeWebrtcBridge,
};

export async function probeAutoTransport(
	wispUrl: string,
	options?: {
		timeoutMs?: number;
		transport?: string;
	}
): Promise<TransportProbeResult | null> {
	const timeoutMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS;
	const cacheKey = wispUrl;

	if (isCacheValid(cacheKey)) {
		const entry = cache.get(cacheKey)!;
		return entry.result;
	}

	const explicitTransport = options?.transport;
	const candidates = explicitTransport
		? TRANSPORT_PRIORITY.filter((t) => t.kind === explicitTransport)
		: TRANSPORT_PRIORITY;

	for (const transport of candidates) {
		const probeFn = PROBES[transport.kind];
		if (!probeFn) continue;

		const start = Date.now();
		let passed = false;
		try {
			passed = await probeFn(wispUrl, timeoutMs);
		} catch {
			// transport probe failed, try next
		}
		const latencyMs = Date.now() - start;

		if (passed) {
			const result: TransportProbeResult = {
				kind: transport.kind,
				label: transport.label,
				latencyMs,
			};
			cache.set(cacheKey, { result, checkedAt: Date.now() });
			return result;
		}
	}

	cache.set(cacheKey, { result: null, checkedAt: Date.now() });
	return null;
}

export function invalidateProbeCache(wispUrl?: string): void {
	if (wispUrl) {
		cache.delete(wispUrl);
	} else {
		cache.clear();
	}
}

export function startAutoTransportReconciler(
	wispUrl: string,
	intervalMs: number = 30_000
): NodeJS.Timer {
	return setInterval(() => {
		invalidateProbeCache(wispUrl);
		probeAutoTransport(wispUrl).catch(() => {});
	}, intervalMs);
}

export async function handleAutoTransportRoute(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	wispUrl: string
): Promise<boolean> {
	if (req.url !== "/__auto-transport") return false;

	const url = new URL(req.url!, `http://${req.headers.host}`);
	const transport = url.searchParams.get("transport") ?? undefined;

	const result = await probeAutoTransport(wispUrl, {
		timeoutMs: PROBE_TIMEOUT_MS,
		transport: transport ?? undefined,
	});

	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(
		JSON.stringify({
			transport: result,
			candidates: TRANSPORT_PRIORITY,
			cached: isCacheValid(wispUrl),
		})
	);
	return true;
}