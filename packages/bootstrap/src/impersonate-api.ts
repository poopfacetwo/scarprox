// TLS Impersonation API endpoints, shared by the bootstrap server and the
// dev server. Kept in its own module (with `.ts` extensioned imports) so both
// the rspack build and `node --experimental-strip-types` can load it directly.

import type http from "http";
import { metrics } from "./metrics.ts";
import { getHttp3Info, setHttp3Runtime } from "./webtransport.ts";
import {
	listProfiles,
	getProfile,
	runSelfTest,
	impersonateRequest,
	detectCurlImpersonate,
} from "./impersonate.ts";

type JsonResult = { ok: boolean; error?: string } & Record<string, unknown>;

function sendJson(res: http.ServerResponse, data: unknown, status = 200) {
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(JSON.stringify(data));
}

async function handleImpersonateProfiles(
	req: http.IncomingMessage,
	res: http.ServerResponse
): Promise<void> {
	const curl = await detectCurlImpersonate().catch(() => ({ available: false }));
	const curlAvailable = (curl as { available: boolean }).available;
	const curlBinary =
		curlAvailable && "binary" in curl ? curl.binary : null;
	const curlVersion =
		curlAvailable && "version" in curl ? curl.version : null;
	const payload: JsonResult = {
		ok: true,
		engine: curlBinary ? "curl-impersonate" : "node:tls",
		curlBinary,
		curlVersion,
		note: curlBinary
			? "BoringSSL-patched curl binary detected: fetches use the curl-impersonate engine with exact JA3/JA4."
			: "No curl-impersonate binary found (set CURL_IMPERSONATE_BIN to enable exact fingerprinting). The node:tls engine emulates cipher suites, signature algorithms and header order; extensions diverge.",
		profiles: listProfiles().map((p) => ({
			name: p.name,
			label: p.label,
			version: p.version,
			alpn: p.alpn,
			expectedJa3: p.expectedJa3,
			expectedJa4: p.expectedJa4,
			cipherCount: p.cipherHex.length,
		})),
	};
	void req;
	sendJson(res, payload);
}

async function handleImpersonateTest(
	req: http.IncomingMessage,
	res: http.ServerResponse
): Promise<void> {
	const url = new URL(req.url!, "http://localhost");
	const profile = url.searchParams.get("profile") || "chrome";
	let name: string;
	try {
		getProfile(profile);
		name = profile;
	} catch {
		sendJson(res, { ok: false, error: `Unknown profile: ${profile}` }, 400);
		return;
	}
	const curl = await detectCurlImpersonate().catch(() => ({ available: false }));
	const curlAvailable = (curl as { available: boolean }).available;
	const result = await runSelfTest(name as Parameters<typeof runSelfTest>[0], {
		curlAvailable,
	});
	const engineNote = curlAvailable
		? `curl-impersonate engine active (${curlBinaryOf(curl)}). The fingerprint below is what the target browser's BoringSSL build produces.`
		: result.engine === "config-only"
			? "ClientHello capture failed in this environment; fingerprint below is synthesized from the profile configuration."
			: "Measured from a real loopback TLS handshake with node:tls. Cipher suite SET and signature algorithms match Chrome exactly; extension layout and cipher order differ (Node runtime limitation). Set CURL_IMPERSONATE_BIN for an exact fingerprint.";
	sendJson(res, { ok: true, ...result, engineNote });
}

function curlBinaryOf(
	curl: ReturnType<typeof detectCurlImpersonate> extends Promise<infer T>
		? T
		: never
): string | null {
	return "binary" in curl ? (curl.binary as string) : null;
}

async function handleImpersonateFetch(
	req: http.IncomingMessage,
	res: http.ServerResponse
): Promise<void> {
	let body = "";
	for await (const chunk of req) body += chunk;
	let input: {
		url?: string;
		profile?: string;
		method?: string;
		headers?: Record<string, string>;
		body?: string;
	} = {};
	try {
		input = JSON.parse(body || "{}");
	} catch {
		sendJson(res, { ok: false, error: "Invalid JSON body" }, 400);
		return;
	}
	if (!input.url) {
		sendJson(res, { ok: false, error: "Missing 'url'" }, 400);
		return;
	}
	let profile;
	try {
		profile = getProfile(input.profile || "chrome");
	} catch {
		sendJson(
			res,
			{ ok: false, error: `Unknown profile: ${input.profile}` },
			400
		);
		return;
	}
	try {
		const response = await impersonateRequest(input.url, {
			profile,
			method: input.method,
			headers: input.headers,
			body: input.body ?? null,
			timeoutMs: 15000,
			maxResponseBytes: 2 * 1024 * 1024,
		});
		sendJson(res, {
			ok: true,
			status: response.status,
			statusText: response.statusText,
			engine: response.engine,
			httpVersion: response.httpVersion,
			elapsedMs: response.elapsedMs,
			headers: response.headers,
			body: response.body.subarray(0, 64 * 1024).toString("utf8"),
		});
	} catch (e) {
		sendJson(res, { ok: false, error: (e as Error).message }, 502);
	}
}

async function handleHttp3Config(
	req: http.IncomingMessage,
	res: http.ServerResponse
): Promise<void> {
	if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
		let body = "";
		for await (const chunk of req) body += chunk;
		let input: {
			altSvc?: string | null;
			wtPath?: string;
			enabled?: boolean;
		} = {};
		try {
			input = JSON.parse(body || "{}");
		} catch {
			sendJson(res, { ok: false, error: "Invalid JSON body" }, 400);
			return;
		}
		let altSvc = input.altSvc;
		if (input.enabled === true && altSvc === undefined) {
			altSvc = `h3=":443"; ma=86400`;
		}
		if (input.enabled === false && altSvc === undefined) {
			altSvc = null;
		}
		setHttp3Runtime({ altSvc, wtPath: input.wtPath });
	}
	sendJson(res, { ok: true, ...getHttp3Info() });
}

/**
 * Dispatches the TLS-impersonation API endpoints. Returns true when the
 * request was handled. Shared by the bootstrap server and the dev server.
 */
export function handleImpersonateRoutes(
	req: http.IncomingMessage,
	res: http.ServerResponse
): boolean {
	if (!req.url) return false;
	let pathname: string;
	try {
		pathname = new URL(req.url, "http://localhost").pathname;
	} catch {
		return false;
	}
	if (pathname === "/impersonate/profiles") {
		metrics.requests.impersonate++;
		void handleImpersonateProfiles(req, res);
		return true;
	}
	if (pathname === "/impersonate/test") {
		metrics.requests.impersonate++;
		void handleImpersonateTest(req, res);
		return true;
	}
	if (pathname === "/impersonate/fetch") {
		metrics.requests.impersonate++;
		void handleImpersonateFetch(req, res);
		return true;
	}
	if (pathname === "/impersonate/h3") {
		metrics.requests.http3++;
		void handleHttp3Config(req, res);
		return true;
	}
	return false;
}