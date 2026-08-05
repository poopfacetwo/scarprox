// Client Hints (Sec-CH-UA) management + browser-like header ordering.
//
// Modern sites use the `Accept-CH` response header to request specific Client
// Hints. The proxy cannot rely on the real browser to answer those requests
// (the hint negotiation happens against the proxy URL space), so we:
//
//   1. track every `Accept-CH` response per origin,
//   2. on subsequent requests to that origin, emit the requested
//      `Sec-CH-UA*` headers from the active Browser Profile — but only when
//      the real browser didn't already send them (pass-through wins),
//   3. enforce a Chrome-like order on the outbound header block, since some
//      bot detectors fingerprint HTTP/2 header ordering.
//
// The default profile is a current Chrome-on-Windows set; all values within
// a profile are mutually consistent (no "Frankenstein" UA).

import { ScramjetFetchHandler } from ".";
import { ScramjetHeaders } from "@/shared";
import { RawHeaders } from "@mercuryworkshop/proxy-transports";
import { _Map } from "@/shared/snapshot";

export type BrowserProfile = {
	name: string;
	ua: string;
	/** sec-ch-ua value, e.g. `"Not)A;Brand";v="99", "Google Chrome";v="127", "Chromium";v="127"` */
	chUa: string;
	/** sec-ch-ua-full-version-list value */
	chUaFullList: string;
	platform: string;
	mobile: string;
	platformVersion: string;
	fullVersion: string;
	model: string;
	arch: string;
	bitness: string;
	wow64: string;
	// --- client-side fields (so the page's JS matches the outbound headers) --
	/** IANA timezone the spoofed Date/Intl APIs report. */
	timezone: string;
	/** Language(s) reported by navigator.language / navigator.languages. */
	language: string;
	languages: string[];
	/** Preferred screen resolution reported when the real one is unusual. */
	screenWidth: number;
	screenHeight: number;
	/** WebGL renderer string reported by getParameter(RENDERER). */
	webglRenderer: string;
	/** WebGL vendor string reported by getParameter(VENDOR). */
	webglVendor: string;
};

export const CHROME_WINDOWS_127: BrowserProfile = {
	name: "Chrome 127 on Windows 11",
	ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36",
	chUa: '"Not)A;Brand";v="99", "Google Chrome";v="127", "Chromium";v="127"',
	chUaFullList:
		'"Not)A;Brand";v="99.0.0.0", "Google Chrome";v="127.0.6533.99", "Chromium";v="127.0.6533.99"',
	platform: "Windows",
	mobile: "?0",
	platformVersion: "15.0.0",
	fullVersion: "127.0.6533.99",
	model: "",
	arch: "x86",
	bitness: "64",
	wow64: "?0",
	timezone: "America/New_York",
	language: "en-US",
	languages: ["en-US", "en"],
	screenWidth: 1920,
	screenHeight: 1080,
	webglRenderer:
		"ANGLE (Generic, NVIDIA GeForce GTX 1080 Direct3D11 vs_5_0 ps_5_0)",
	webglVendor: "Google Inc. (NVIDIA)",
};

export const CHROME_MACOS_127: BrowserProfile = {
	name: "Chrome 127 on macOS 14",
	ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36",
	chUa: '"Not)A;Brand";v="99", "Google Chrome";v="127", "Chromium";v="127"',
	chUaFullList:
		'"Not)A;Brand";v="99.0.0.0", "Google Chrome";v="127.0.6533.99", "Chromium";v="127.0.6533.99"',
	platform: "macOS",
	mobile: "?0",
	platformVersion: "14.5.0",
	fullVersion: "127.0.6533.99",
	model: "",
	arch: "x86",
	bitness: "64",
	wow64: "?0",
	timezone: "America/Los_Angeles",
	language: "en-US",
	languages: ["en-US", "en"],
	screenWidth: 2560,
	screenHeight: 1440,
	webglRenderer:
		"ANGLE (Apple, Apple M2, OpenGL 4.1 Metal - 88)",
	webglVendor: "Apple Inc.",
};

export const SAFARI_MACOS_17: BrowserProfile = {
	name: "Safari 17 on macOS 14",
	ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
	chUa: '"Not_A Brand";v="8", "Safari";v="17", "AppleWebKit";v="605"',
	chUaFullList:
		'"Not_A Brand";v="8.0.0.0", "Safari";v="17.4.0.0", "AppleWebKit";v="605.1.15.0"',
	platform: "macOS",
	mobile: "?0",
	platformVersion: "14.5.0",
	fullVersion: "17.4",
	model: "",
	arch: "x86",
	bitness: "64",
	wow64: "?0",
	timezone: "Europe/Berlin",
	language: "en-GB",
	languages: ["en-GB", "en"],
	screenWidth: 2560,
	screenHeight: 1440,
	webglRenderer: "Apple GPU",
	webglVendor: "Apple Inc.",
};

export const BROWSER_PROFILES: BrowserProfile[] = [
	CHROME_WINDOWS_127,
	CHROME_MACOS_127,
	SAFARI_MACOS_17,
];

export function profileByName(name: string | undefined): BrowserProfile {
	if (name) {
		const found = BROWSER_PROFILES.find((p) => p.name === name);
		if (found) return found;
	}
	return CHROME_WINDOWS_127;
}

/**
 * Maps a requested Client Hint name to the header it should produce. Returns
 * null for hints we can't honor.
 */
const HINT_HEADERS: Record<string, (p: BrowserProfile) => [string, string]> = {
	"sec-ch-ua": (p) => ["sec-ch-ua", p.chUa],
	"sec-ch-ua-full-version-list": (p) => ["sec-ch-ua-full-version-list", p.chUaFullList],
	"sec-ch-ua-mobile": (p) => ["sec-ch-ua-mobile", p.mobile],
	"sec-ch-ua-platform": (p) => ["sec-ch-ua-platform", p.platform],
	"sec-ch-ua-platform-version": (p) => ["sec-ch-ua-platform-version", p.platformVersion],
	"sec-ch-ua-full-version": (p) => ["sec-ch-ua-full-version", p.fullVersion],
	"sec-ch-ua-arch": (p) => ["sec-ch-ua-arch", `"${p.arch}"`],
	"sec-ch-ua-bitness": (p) => ["sec-ch-ua-bitness", `"${p.bitness}"`],
	"sec-ch-ua-model": (p) => ["sec-ch-ua-model", `"${p.model}"`],
	"sec-ch-ua-wow64": (p) => ["sec-ch-ua-wow64", p.wow64],
};

// per-handler origin -> requested hints
const hintStore = new WeakMap<
	ScramjetFetchHandler,
	_Map<string, string[]>
>();

/** Record the `Accept-CH` hints a response asks for, per origin. */
export function trackAcceptCh(
	handler: ScramjetFetchHandler,
	url: URL,
	rawHeaders: RawHeaders
) {
	for (const [key, value] of rawHeaders) {
		if (key.toLowerCase() !== "accept-ch") continue;
		const hints = value
			.split(",")
			.map((h) => h.trim().toLowerCase())
			.filter((h) => h.length > 0);
		if (hints.length === 0) continue;
		let map = hintStore.get(handler);
		if (!map) {
			map = new _Map();
			hintStore.set(handler, map);
		}
		map.set(url.origin, hints);
	}
}

/**
 * Emit the stored `Accept-CH`-requested hints for this origin, unless the
 * real browser already produced the header itself. Values come from the
 * active Browser Profile so every header in the set is mutually consistent.
 */
export function applyClientHints(
	headers: ScramjetHeaders,
	handler: ScramjetFetchHandler,
	url: URL
) {
	const profile = profileByName(handler.context.config.browserProfile);
	// transports with no browser UA of their own (libcurl) get the profile's
	// UA so the outbound identity is consistent with the Client Hints
	if (!headers.has("user-agent")) headers.set("user-agent", profile.ua);
	const map = hintStore.get(handler);
	if (!map) return;
	const hints = map.get(url.origin);
	if (!hints) return;
	for (const hint of hints) {
		if (headers.has(hint)) continue;
		const make = HINT_HEADERS[hint];
		if (!make) continue;
		const [name, value] = make(profile);
		headers.set(name, value);
	}
}

/**
 * Chrome-like ordering for the outbound header block. Pseudo-header ordering
 * ( :method / :path ... ) is the transport's job; this only orders the
 * regular headers that survive into the HTTP/2 HEADERS frame.
 *
 * Reference order (Chrome 127, proxied request):
 *   sec-ch-ua* -> user-agent -> accept* -> sec-fetch-* -> origin/referer
 *   -> cookie -> cache-control/pragma -> misc (alphabetical)
 */
const HEADER_ORDER = [
	"upgrade-insecure-requests",
	"sec-ch-ua",
	"sec-ch-ua-arch",
	"sec-ch-ua-bitness",
	"sec-ch-ua-full-version",
	"sec-ch-ua-full-version-list",
	"sec-ch-ua-mobile",
	"sec-ch-ua-model",
	"sec-ch-ua-platform",
	"sec-ch-ua-platform-version",
	"sec-ch-ua-wow64",
	"user-agent",
	"accept",
	"accept-encoding",
	"accept-language",
	"sec-fetch-site",
	"sec-fetch-mode",
	"sec-fetch-user",
	"sec-fetch-dest",
	"sec-fetch-storage-access",
	"origin",
	"referer",
	"cookie",
	"cache-control",
	"pragma",
	"priority",
	"te",
	"x-requested-with",
];

export function orderRequestHeaders(headers: ScramjetHeaders): ScramjetHeaders {
	const raw = headers.toRawHeaders();
	const present = new _Map<string, string>();
	for (const [k, v] of raw) present.set(k.toLowerCase(), v);

	const ordered = new ScramjetHeaders();
	for (const name of HEADER_ORDER) {
		if (present.has(name)) {
			ordered.set(name, present.get(name)!);
			present.delete(name);
		}
	}
	// remaining headers, stable alphabetical
	const rest = [...present.keys()].sort();
	for (const name of rest) {
		ordered.set(name, present.get(name)!);
	}
	return ordered;
}
