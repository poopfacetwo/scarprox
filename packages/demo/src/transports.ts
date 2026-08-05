import LibcurlClient from "@mercuryworkshop/libcurl-transport";
import EpoxyClient from "@mercuryworkshop/epoxy-transport";
import { WebTransportClient } from "@mercuryworkshop/scramjet";
import type { AvailableTransports } from "./store";
import { WebRTCTransport } from "./p2p";

/**
 * Transport registry for the demo.
 *
 * Every selectable transport kind declares how to construct it, whether the
 * current environment can even run it, and where it sits in the "auto"
 * priority cascade (lower `priority` = tried first).
 *
 * libcurl, epoxy and webrtc-bridge (P2P DataChannels over the signaling
 * relay) ship working factories today. webtransport (native QUIC via the
 * Wisp-over-WebTransport gateway client in the scramjet package) lights up
 * whenever the browser has `WebTransport` AND the QUIC edge advertises the
 * gateway contract; it probes cleanly and the auto cascade simply skips it
 * when no edge exists. impersonate-wasm (Emscripten-compiled
 * curl-impersonate) stays a registered slot until its WASM bundle ships.
 */

export type TransportHandle = LibcurlClient | EpoxyClient | WebRTCTransport | WebTransportClient;

export type TransportSpec = {
	kind: AvailableTransports;
	label: string;
	/** Auto-cascade priority. Lower number = tried first. */
	priority: number;
	/** Why the transport is not usable yet (shown in the settings UI). */
	reason?: string;
	supported: () => boolean;
	create: (wispUrl: string) => TransportHandle;
};

const REGISTRY: TransportSpec[] = [
	{
		kind: "webtransport",
		label: "WebTransport (QUIC)",
		priority: 10,
		reason:
			"Needs a WebTransport-capable browser and a QUIC edge that terminates the gateway contract (see the h3 manifest).",
		supported: () => typeof globalThis.WebTransport === "function",
		create: (wispUrl) => new WebTransportClient(wispUrl),
	},
	{
		kind: "impersonate-wasm",
		label: "Impersonate (BoringSSL curl)",
		priority: 20,
		reason:
			"Needs the Emscripten-compiled curl-impersonate WASM bundle; the build toolchain is not present in this repo.",
		supported: () => false,
		create: () => {
			throw new Error(
				"impersonate-wasm is registered but has no factory yet — WASM bundle not built."
			);
		},
	},
	{
		kind: "epoxy",
		label: "Epoxy",
		priority: 30,
		supported: () => true,
		create: (wispUrl) => new EpoxyClient({ wisp: wispUrl }),
	},
	{
		kind: "libcurl",
		label: "Libcurl",
		priority: 40,
		supported: () => true,
		create: (wispUrl) => new LibcurlClient({ wisp: wispUrl }),
	},
	{
		kind: "webrtc-bridge",
		label: "WebRTC bridge (P2P)",
		priority: 50,
		reason: "No RTCPeerConnection in this environment (non-browser).",
		supported: () => typeof globalThis.RTCPeerConnection === "function",
		create: (wispUrl) => new WebRTCTransport(wispUrl),
	},
];

export function getTransportSpec(
	kind: AvailableTransports
): TransportSpec | undefined {
	return REGISTRY.find((spec) => spec.kind === kind);
}

/** Capability + gating info for the settings UI. */
export function getTransportAvailability(kind: AvailableTransports): {
	supported: boolean;
	reason?: string;
} {
	const spec = getTransportSpec(kind);
	if (!spec) return { supported: false, reason: "Unknown transport." };
	return { supported: spec.supported(), reason: spec.reason };
}

export function createTransport(
	kind: AvailableTransports,
	wispUrl: string
): TransportHandle {
	const spec = getTransportSpec(kind);
	if (!spec) throw new Error(`Unknown transport kind: ${kind}`);
	return spec.create(wispUrl);
}

/**
 * The "auto" cascade: every supported transport, in priority order. Gated
 * transports (unsupported in this environment) are skipped entirely.
 */
export function autoTransportCandidates(): TransportSpec[] {
	return REGISTRY.filter((spec) => spec.kind !== "auto" && spec.supported()).sort(
		(a, b) => a.priority - b.priority
	);
}