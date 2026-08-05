// /workspaces/Flopy/packages/bootstrap/src/client.ts

import { loadScript, registerSw } from "./clientcommon";
import { BootstrapOptions, wispUrlWithToken } from "./common";
import type { ProxyTransport } from "@mercuryworkshop/proxy-transports";
import type EpoxyClient from "@mercuryworkshop/epoxy-transport";
import type LibcurlClient from "@mercuryworkshop/libcurl-transport";
import * as ControllerApi from "@mercuryworkshop/scramjet-controller";

export async function init(cfg: BootstrapOptions) {
	const sw = await registerSw(cfg.swPath);
	return await loadRest(sw, cfg);
}

function resolvedWispPath(cfg: BootstrapOptions): string {
	return wispUrlWithToken(
		`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${cfg.wispPath}`,
		cfg.wispToken
	);
}

async function constructTransport(
	cfg: BootstrapOptions,
	transportName: "epoxy" | "libcurl"
): Promise<ProxyTransport> {
	const wisp = resolvedWispPath(cfg);

	if (transportName === "epoxy") {
		await loadScript(cfg.epoxyClientPath);
		const EpoxyCtor: typeof EpoxyClient = (window as any).EpoxyTransport
			.EpoxyClient;
		return new EpoxyCtor({ wisp });
	}

	await loadScript(cfg.libcurlClientPath);
	const LibcurlCtor: typeof LibcurlClient = (window as any).LibcurlTransport
		.LibcurlClient;
	return new LibcurlCtor({ wisp });
}

/**
 * Verify a transport actually works end to end by initializing it and making
 * a tiny request to the proxy's own origin through it. This catches the
 * common failure modes early:
 *
 *   - wisp server unreachable / wrong wisp path,
 *   - the transport's wasm failed to initialize,
 *   - the server rejected the connection.
 */
async function healthCheckTransport(
	transport: ProxyTransport,
	timeoutMs = 5000
): Promise<boolean> {
	try {
		await transport.init();

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			await transport.request(
				new URL(location.origin + "/"),
				"GET",
				null,
				[],
				controller.signal
			);
			return true;
		} finally {
			clearTimeout(timer);
		}
	} catch (e) {
		console.warn("[scramjet-bootstrap] transport health check failed:", e);
		return false;
	}
}

const TRANSPORT_FALLBACK_ORDER = ["libcurl", "epoxy"] as const;

export async function loadRest(sw: ServiceWorker, cfg: BootstrapOptions) {
	await loadScript(cfg.scramjetBundlePath);
	await loadScript(cfg.scramjetControllerApiPath);
	await loadScript(cfg.scramjetUtilsBundlePath);

	let transport!: ProxyTransport;
	let selected: string;

	if (cfg.transport === "auto") {
		// Self-healing: try each transport in turn, keep the first one that
		// passes a live health check. The user gets a working proxy instead
		// of a hard failure when their preferred transport misbehaves.
		console.log(
			"[scramjet-bootstrap] transport is 'auto', probing:",
			TRANSPORT_FALLBACK_ORDER.join(", ")
		);
		for (const candidate of TRANSPORT_FALLBACK_ORDER) {
			try {
				const t = await constructTransport(cfg, candidate);
				if (await healthCheckTransport(t)) {
					transport = t;
					selected = candidate;
					break;
				}
				console.warn(
					`[scramjet-bootstrap] transport '${candidate}' failed health check, trying next`
				);
			} catch (e) {
				console.warn(
					`[scramjet-bootstrap] transport '${candidate}' failed to construct:`,
					e
				);
			}
		}
		if (!transport) {
			throw new Error(
				"[scramjet-bootstrap] all transports failed health checks. " +
					"Is the wisp server running at " +
					resolvedWispPath(cfg) +
					"? This site may require a transport that is disabled."
			);
		}
	} else {
		if (cfg.transport === "epoxy" || cfg.transport === "libcurl") {
			transport = await constructTransport(cfg, cfg.transport);
		} else {
			throw new Error("Bare transport not implemented yet");
		}
		selected = cfg.transport;
	}

	console.log(`[scramjet-bootstrap] using '${selected}' transport`);

	const { Controller, config } = (window as any)
		.$scramjetController as typeof ControllerApi;
	config.injectPath = cfg.scramjetControllerInjectPath;
	config.wasmPath = cfg.scramjetWasmPath;
	config.scramjetPath = cfg.scramjetBundlePath;

	const controller = new Controller({
		serviceworker: sw,
		transport,
	});

	return controller;
}
