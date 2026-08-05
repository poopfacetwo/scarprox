import LoadInterstitial from "./components/LoadInterstitial";
import App from "./App";
import LibcurlClient from "@mercuryworkshop/libcurl-transport";
import { defaultConfig, Tap } from "@mercuryworkshop/scramjet";
import { Controller } from "@mercuryworkshop/scramjet-controller";
import { HttpCachePlugin } from "@mercuryworkshop/scramjet-utils";
import {
	autoTransportCandidates,
	createTransport,
	type TransportHandle,
} from "./transports";
import { demoSettingsStore, aiSettingsStore, browserProfileStore } from "./store";
import { createState } from "dreamland/core";
import { installAIMessageListener, setupAI } from "./ai";
import {
	installSemanticMessageListener,
	setupSemantic,
} from "./semantic";
import { setupMedia } from "./media";
import { startExitNode } from "./p2p";

let app = document.getElementById("app")!;

let controller: InstanceType<typeof Controller>;
const cachePlugin = new HttpCachePlugin();

// Reactive view of transport health, surfaced in the performance dashboard.
export const transportHealthState = createState({
	status: "unknown" as "unknown" | "healthy" | "degraded",
	checks: 0,
	failures: 0,
	lastChecked: 0,
	lastReconnect: 0,
});

export function getTransport(): TransportHandle {
	const wispUrl = demoSettingsStore.wispUrl;
	const selected = demoSettingsStore.transport;
	if (selected !== "auto") {
		try {
			return createTransport(selected, wispUrl);
		} catch (e) {
			console.warn(
				`[demo] transport "${selected}" is unavailable (${(e as Error).message}); falling back to libcurl`
			);
		}
	}
	return new LibcurlClient({ wisp: wispUrl });
}

// Structural subset of the transport interface we need for health checks;
// both libcurl and epoxy clients satisfy it.
type HealthCheckableTransport = {
	init: () => Promise<void>;
	request: (
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: [string, string][],
		signal: AbortSignal | undefined
	) => Promise<unknown>;
};

// Probe a real external HTTPS endpoint (not our own origin) so the check
// exercises the actual TLS stack a transport will use on the upstream leg.
// A transport that only reaches same-origin hosts but fails real TLS is
// exactly the kind of thing "auto" must reject.
const HEALTH_CHECK_URL = "https://example.com/";

async function healthCheckTransport(
	transport: HealthCheckableTransport
): Promise<boolean> {
	try {
		await transport.init();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 5000);
		try {
			await transport.request(
				new URL(HEALTH_CHECK_URL),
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
		console.warn("[demo] transport health check failed:", e);
		return false;
	}
}

export async function getTransportAuto(): Promise<TransportHandle> {
	const wispUrl = demoSettingsStore.wispUrl;
	if (demoSettingsStore.transport !== "auto") return getTransport();

	const candidates = autoTransportCandidates();
	console.log(
		"[demo] transport is 'auto', probing in priority order: " +
			candidates.map((c) => c.label).join(" -> ")
	);
	for (const spec of candidates) {
		let candidate: TransportHandle;
		try {
			candidate = spec.create(wispUrl);
		} catch (e) {
			console.warn(
				`[demo] transport "${spec.kind}" failed to construct:`,
				e
			);
			continue;
		}
		if (await healthCheckTransport(candidate)) return candidate;
	}
	throw new Error(
		"All transports failed health checks — is the wisp server reachable at " +
			wispUrl +
			"? This site may require a transport that is disabled."
	);
}

// ---------------------------------------------------------------------------
// Transport health monitoring + auto-reconnect.
//
// The controller fires `transportHooks.error` whenever a proxied request
// fails inside the transport; we health-check the current transport and, if
// it's dead, build a fresh one (respecting the "auto" setting) and hand it
// back so the controller retries the failed request once. A background timer
// also probes the transport periodically so a silently-dead tunnel gets
// replaced before the next navigation hits it.
// ---------------------------------------------------------------------------

const TRANSPORT_HEALTH_CHECK_INTERVAL_MS = 30_000;

function setupTransportHealthMonitoring(
	controller: InstanceType<typeof Controller>
): void {
	let checking = false;

	// eslint-disable-next-line no-inner-declarations
	async function maybeReplaceTransport(): Promise<boolean> {
		const current = controller.transport;
		if (await healthCheckTransport(current)) {
			transportHealthState.status = "healthy";
			transportHealthState.checks++;
			transportHealthState.lastChecked = Date.now();
			return false;
		}
		transportHealthState.status = "degraded";
		transportHealthState.checks++;
		transportHealthState.failures++;
		transportHealthState.lastChecked = Date.now();
		console.warn("[demo] transport health check failed; reconnecting");
		try {
			const fresh = await getTransportAuto();
			if (fresh !== current) {
				controller.setTransport(fresh);
				transportHealthState.lastReconnect = Date.now();
				console.log("[demo] transport replaced");
			}
			transportHealthState.status = "healthy";
			return true;
		} catch (e) {
			console.error(
				"[demo] all transports unhealthy; keeping current one:",
				e
			);
		}
		return false;
	}

	Tap.tap(
		controller.transportHooks.error,
		async (_context, props) => {
			if (checking) return;
			checking = true;
			try {
				props.setTransport = (await maybeReplaceTransport())
					? controller.transport
					: undefined;
			} finally {
				checking = false;
			}
		},
		undefined,
		{ after: [] }
	);

	setInterval(() => {
		if (checking) return;
		checking = true;
		// Run async but don't serialize with the hook path; failures inside
		// the interval are just logged, never thrown into the page.
		void maybeReplaceTransport().finally(() => {
			checking = false;
		});
	}, TRANSPORT_HEALTH_CHECK_INTERVAL_MS);
}

async function waitForControllerOrReady(timeoutMs = 10000): Promise<void> {	if (navigator.serviceWorker.controller) return;

	const ready = navigator.serviceWorker.ready.then(() => {});
	const controllerChanged = new Promise<void>((resolve) => {
		const onChange = () => {
			navigator.serviceWorker.removeEventListener("controllerchange", onChange);
			resolve();
		};
		navigator.serviceWorker.addEventListener("controllerchange", onChange, {
			once: true,
		} as any);
	});
	const timeout = new Promise<void>((resolve) =>
		setTimeout(resolve, timeoutMs)
	);

	// Wait for whichever happens first; on timeout we continue to avoid blocking the UI.
	await Promise.race([ready, controllerChanged, timeout]);
}

async function init() {
	const interstitial: any = (
		<LoadInterstitial status={"Loading"}></LoadInterstitial>
	);
	document.body.append(interstitial);
	interstitial.showModal();

	try {
		const registration = await navigator.serviceWorker.register("./sw.js");

		// Non-blocking progress updates on state transitions.
		const updateStatus = (sw: ServiceWorker | null) => {
			if (!sw) return;
			const set = (msg: string) => (interstitial.$.state.status = msg);
			const apply = () => {
				switch (sw.state) {
					case "installing":
						set("Installing service worker...");
						break;
					case "installed":
						set("Service worker installed, waiting to activate...");
						break;
					case "activating":
						set("Activating service worker...");
						break;
					case "activated":
						set("Service worker activated");
						break;
					case "redundant":
						set("Service worker became redundant");
						break;
				}
			};
			apply();
			sw.addEventListener("statechange", apply);
		};

		updateStatus(registration.installing ?? registration.waiting ?? null);

		// Wait for control or readiness with a timeout; don't hang the UI on updates.
		interstitial.$.state.status =
			"Waiting for service worker to take control...";
		await waitForControllerOrReady(10000);
		interstitial.$.state.status =
			"Service worker ready, waiting for controller init";
		const readySw = navigator.serviceWorker.controller ?? registration.active;
		if (!readySw) {
			throw new Error("No service worker available for controller");
		}
		controller = new Controller({
			serviceworker: readySw,
			transport: await getTransportAuto(),
			scramjetConfig: defaultConfig,
			securityLevel: "balanced",
		});
		await controller.wait();
		console.log(controller);
		setupTransportHealthMonitoring(controller);
		interstitial.$.state.status = "Controller initialized";
		interstitial.close();
	} catch (e) {
		console.error("Error during service worker registration:", e);
		// Always close the modal on error to prevent hanging UI.
		try {
			interstitial.close();
		} catch {}
		app.innerText =
			"Failed to register service worker. Check console for details.";
	}
}

async function mount() {
	try {
		setupAI({
			getSettings: () => aiSettingsStore,
			onHealResult: ({ url, ok }) => {
				console.log(
					ok
						? `[ai] healed script on ${url}`
						: `[ai] no fix produced for ${url}`
				);
			},
		});
		installAIMessageListener();
		setupSemantic({ getSettings: () => aiSettingsStore });
		installSemanticMessageListener();
		setupMedia();
		// Join the P2P swarm as an exit node: every tab serves swarm requests
		// with a real browser transport so the "webrtc-bridge" transport can
		// route through peers when this peer dies.
		startExitNode();
		const root = <App />;
		app.replaceWith(root);
	} catch (e) {
		let err = e as any;
		app.replaceWith(
			document.createTextNode(
				`Error mounting: ${"message" in err ? err.message : err}`
			)
		);
		console.error(err);
		throw e;
	}
}

// If this page is running inside a proxied frame (path starts with the
// controller prefix), never boot the demo: it would register its own service
// worker relative to the frame URL and nest more frames — the self-embedding
// loop that happens when a proxied navigation misses the SW.
if (location.pathname.startsWith("/~/sj/")) {
	document.getElementById("app")!.textContent = "";
} else {
	init().then(() => mount());
}

export { controller, cachePlugin };
