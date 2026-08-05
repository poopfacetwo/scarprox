import { createStore } from "dreamland/core";
import type { MediaFilterPreset } from "@mercuryworkshop/scramjet";

export type AvailableTransports =
	| "libcurl"
	| "epoxy"
	| "auto"
	| "webtransport"
	| "impersonate-wasm"
	| "webrtc-bridge";

export const AVAILABLE_TRANSPORTS: ReadonlyArray<{
	value: AvailableTransports;
	label: string;
}> = [
	{ value: "libcurl", label: "Libcurl" },
	{ value: "epoxy", label: "Epoxy" },
	{ value: "auto", label: "Auto (self-healing)" },
	{ value: "webtransport", label: "WebTransport (QUIC)" },
	{ value: "impersonate-wasm", label: "Impersonate (BoringSSL)" },
	{ value: "webrtc-bridge", label: "WebRTC bridge (P2P)" },
];
const DEFAULT_WISP_URL = import.meta.env.VITE_WISP_URL;
const DEFAULT_TRANSPORT: AvailableTransports = "libcurl";
const DEFAULT_HOME_URL = "https://google.com";
const DEFAULT_MAX_REQUESTS = 200;

export const demoSettingsStore = createStore(
	{
		transport: DEFAULT_TRANSPORT as AvailableTransports,
		wispUrl: DEFAULT_WISP_URL,
		homeUrl: DEFAULT_HOME_URL,
		maxRequests: DEFAULT_MAX_REQUESTS,
		history: [] as string[],
		bookmarks: [] as { url: string; title: string }[],
	},
	{
		ident: "scramjet-demo-settings",
		backing: "localstorage",
		autosave: "auto",
	}
);

/**
 * AI (LLM) settings for the optional "AI heal" feature. The master switch is
 * OFF by default — nothing is ever sent to an LLM until the user enables it.
 */
export type AiSettings = {
	/** Master switch. Default: OFF. */
	enabled: boolean;
	/** "groq" | "openrouter". */
	provider: "groq" | "openrouter";
	/** Model name; empty string means provider default. */
	model: string;
	/** Optional key override; empty string falls back to .env keys. */
	apiKey: string;
	/** Heal broken scripts by asking the LLM. Only used when enabled. */
	healErrors: boolean;
	/** Send the failing site's JS to the LLM (privacy). Only used when enabled. */
	sendSiteCode: boolean;
	/** Extra Groq keys beyond the first (fallback rotation). */
	extraKeys: string[];
};

export const aiSettingsStore = createStore<AiSettings>(
	{
		enabled: false,
		provider: "groq",
		model: "",
		apiKey: "",
		healErrors: true,
		sendSiteCode: true,
		extraKeys: [],
	},
	{
		ident: "scramjet-demo-ai-settings",
		backing: "localstorage",
		autosave: "auto",
	}
);

export function allGroqKeys(): string[] {
	const keys = [aiSettingsStore.apiKey, ...aiSettingsStore.extraKeys].filter(
		(k) => k.trim().length > 0
	);
	return keys;
}

/**
 * Real-Time Media Deepfakes — active filter preset. The page hook in the
 * proxied frames reads this over the `$scramjet$media$filter` channel at
 * getUserMedia time and applies it per-frame to every captured track.
 * "off" = no interception even though the flag may be on.
 */
export type MediaSettings = {
	preset: MediaFilterPreset;
	audioGain: number;
};

export const mediaSettingsStore = createStore<MediaSettings>(
	{ preset: "off", audioGain: 1 },
	{
		ident: "scramjet-demo-media-settings",
		backing: "localstorage",
		autosave: "auto",
	}
);

/**
 * Active Browser Profile. Empty string = no profile (per-session randomized
 * fingerprints, default behavior). Otherwise the name must match one of the
 * BROWSER_PROFILES exported by the core, which pins Client Hints, timezone,
 * screen, WebGL strings and language to one consistent identity.
 */
export const browserProfileStore = createStore<{ name: string }>(
	{ name: "" },
	{
		ident: "scramjet-demo-browser-profile",
		backing: "localstorage",
		autosave: "auto",
	}
);

export function normalizeWispUrl(value: string) {
	const trimmed = value.trim();
	if (!trimmed) {
		throw new TypeError("Wisp URL is required.");
	}

	let normalized = trimmed;
	if (!normalized.startsWith("ws://") && !normalized.startsWith("wss://")) {
		normalized = `ws://${normalized}`;
	}

	const parsed = new URL(normalized);
	if (!parsed.pathname || parsed.pathname === "") {
		parsed.pathname = "/";
	}
	if (!parsed.pathname.endsWith("/")) {
		parsed.pathname = `${parsed.pathname}/`;
	}

	return parsed.toString();
}

export function normalizeHomeUrl(value: string) {
	const trimmed = value.trim();
	if (!trimmed) {
		throw new TypeError("Home page URL is required.");
	}

	const normalized = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
		? trimmed
		: `https://${trimmed}`;

	return new URL(normalized).toString();
}

export function normalizeTransport(value: string): AvailableTransports {
	if (AVAILABLE_TRANSPORTS.some((t) => t.value === value)) {
		return value as AvailableTransports;
	}
	throw new TypeError(`Unknown transport: ${value}`);
}

export function normalizeMaxRequests(value: string | number) {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) {
		throw new TypeError("Request log limit must be a number.");
	}

	const rounded = Math.round(parsed);
	if (rounded < 10 || rounded > 5000) {
		throw new RangeError("Request log limit must be between 10 and 5000.");
	}

	return rounded;
}

export const demoSettingsDefaults = {
	wispUrl: normalizeWispUrl(DEFAULT_WISP_URL),
	transport: DEFAULT_TRANSPORT,
	homeUrl: normalizeHomeUrl(DEFAULT_HOME_URL),
	maxRequests: DEFAULT_MAX_REQUESTS,
};
