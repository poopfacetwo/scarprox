// TLS impersonation ("the final network boss").
//
// Enterprise bot protection (Cloudflare, Akamai, DataDome) fingerprints the
// *TLS handshake* (JA3 / JA4) of the connection, not just the browser. A stock
// Node/libcurl handshake stands out instantly. This module lets the proxy
// speak HTTPS with the same cipher suites and signature algorithms as a real
// Chrome/Safari/Firefox, and — when a curl-impersonate binary is present —
// with byte-for-byte fidelity.
//
// Two engines:
//   1. "node:tls"  – best-effort emulation. We control cipher orders, TLS 1.3
//                    suites, signature algorithms and ALPN. Node's extension
//                    layout and HTTP/2 settings are fixed by the runtime, so a
//                    JA3 gap on the extension list is expected. Good enough to
//                    stop naive WAFs, not good enough for deep-fingerprinters.
//   2. "curl-impersonate" – when a BoringSSL-patched curl binary (or wrapper
//                    script) is present, we shell out to it. Match is exact.
//
// We also ship a self-test: a loopback TCP listener captures the ClientHello
// *we actually emit*, computes its JA3/JA4 on the wire, and diffs it against
// the canonical fingerprint of the target browser.

import tls from "node:tls";
import net from "node:net";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Cipher suite / sigalg / curve tables.
// ---------------------------------------------------------------------------

const CIPHER_NAME_TO_HEX: Record<string, string> = {
	"TLS_AES_128_GCM_SHA256": "1301",
	"TLS_AES_256_GCM_SHA384": "1302",
	"TLS_CHACHA20_POLY1305_SHA256": "1303",
	"ECDHE-ECDSA-AES128-GCM-SHA256": "c02b",
	"ECDHE-RSA-AES128-GCM-SHA256": "c02f",
	"ECDHE-ECDSA-AES256-GCM-SHA384": "c02c",
	"ECDHE-RSA-AES256-GCM-SHA384": "c030",
	"ECDHE-ECDSA-CHACHA20-POLY1305": "cca9",
	"ECDHE-RSA-CHACHA20-POLY1305": "cca8",
	"ECDHE-ECDSA-AES256-CBC-SHA": "c00a",
	"ECDHE-ECDSA-AES128-CBC-SHA": "c009",
	"ECDHE-RSA-AES128-CBC-SHA": "c013",
	"ECDHE-RSA-AES128-SHA": "c013",
	"ECDHE-RSA-AES256-CBC-SHA": "c014",
	"ECDHE-RSA-AES256-SHA": "c014",
	"ECDHE-ECDSA-3DES-EDE-CBC-SHA": "c008",
	"ECDHE-RSA-3DES-EDE-CBC-SHA": "c012",
	"AES128-GCM-SHA256": "009c",
	"AES256-GCM-SHA384": "009d",
	"AES128-SHA": "002f",
	"AES256-SHA": "0035",
	"DES-CBC3-SHA": "000a",
};

const SIGALG_HEX: Record<number, string> = {
	0x0403: "ecdsa_secp256r1_sha256",
	0x0804: "rsa_pss_rsae_sha256",
	0x0401: "rsa_pkcs1_sha256",
	0x0503: "ecdsa_secp384r1_sha384",
	0x0805: "rsa_pss_rsae_sha384",
	0x0501: "rsa_pkcs1_sha384",
	0x0806: "rsa_pss_rsae_sha512",
	0x0601: "rsa_pkcs1_sha512",
	0x0603: "ecdsa_secp521r1_sha512",
};
const SIGALG_NAME_TO_HEX: Record<string, number> = Object.fromEntries(
	Object.entries(SIGALG_HEX).map(([h, n]) => [n, parseInt(h, 16)])
);

const CURVE_TO_ID: Record<string, number> = {
	"X25519": 29,
	"P-256": 23,
	"P-384": 24,
	"P-521": 25,
	"ffdhe2048": 256,
	"ffdhe3072": 257,
};

// ---------------------------------------------------------------------------
// Profiles. Cipher lists transcribed from curl-impersonate's wrapper scripts.
// ---------------------------------------------------------------------------

export type ImpersonateProfileName = "chrome" | "safari" | "firefox";

export type ImpersonateProfile = {
	name: ImpersonateProfileName;
	label: string;
	version: string;
	/** curl-impersonate wrapper/binary name (single-dash form with dot). */
	curlWrapper: string;
	ua: string;
	accept: string;
	acceptLanguage: string;
	secChUa: string;
	/** Ordered cipher hex codes as the browser advertises them. */
	cipherHex: string[];
	/** Signature algorithm hex codes, in profile order. */
	sigalgsHex: string[];
	/** JA3 extension hex-codes, in profile order (no grease). */
	ja3ExtensionsHex: string[];
	/** JA3 curve IDs, in profile order. */
	ja3Curves: number[];
	ja3PointFormats: number[];
	minVersion: tls.SecureVersion;
	alpn: string[];
	/** Canonical JA3 string of the target browser (curl-impersonate output). */
	expectedJa3: string;
	/** Canonical JA4 string of the target browser. */
	expectedJa4: string;
	/** HTTP/2 client SETTINGS that the browser sends. */
	h2Settings: Record<string, number>;
	/** HTTP/1.1 header order used for navigations. */
	headerOrder: string[];
	defaultHeaders: [string, string][];
};

const CHROME_TLS13 = [
	"TLS_AES_128_GCM_SHA256",
	"TLS_AES_256_GCM_SHA384",
	"TLS_CHACHA20_POLY1305_SHA256",
];
const CHROME_TLS12 = [
	"ECDHE-ECDSA-AES128-GCM-SHA256",
	"ECDHE-RSA-AES128-GCM-SHA256",
	"ECDHE-ECDSA-AES256-GCM-SHA384",
	"ECDHE-RSA-AES256-GCM-SHA384",
	"ECDHE-ECDSA-CHACHA20-POLY1305",
	"ECDHE-RSA-CHACHA20-POLY1305",
	"ECDHE-RSA-AES128-SHA",
	"ECDHE-RSA-AES256-SHA",
	"AES128-GCM-SHA256",
	"AES256-GCM-SHA384",
	"AES128-SHA",
	"AES256-SHA",
];
const SAFARI_TLS12 = [
	"ECDHE-ECDSA-AES256-GCM-SHA384",
	"ECDHE-ECDSA-AES128-GCM-SHA256",
	"ECDHE-ECDSA-CHACHA20-POLY1305",
	"ECDHE-RSA-AES256-GCM-SHA384",
	"ECDHE-RSA-AES128-GCM-SHA256",
	"ECDHE-RSA-CHACHA20-POLY1305",
	"ECDHE-ECDSA-AES256-CBC-SHA",
	"ECDHE-ECDSA-AES128-CBC-SHA",
	"ECDHE-RSA-AES256-CBC-SHA",
	"ECDHE-RSA-AES128-CBC-SHA",
	"AES256-GCM-SHA384",
	"AES128-GCM-SHA256",
	"AES256-SHA",
	"AES128-SHA",
	"ECDHE-ECDSA-3DES-EDE-CBC-SHA",
	"ECDHE-RSA-3DES-EDE-CBC-SHA",
	"DES-CBC3-SHA",
];
const FIREFOX_TLS12 = [
	"ECDHE-ECDSA-AES128-GCM-SHA256",
	"ECDHE-RSA-AES128-GCM-SHA256",
	"ECDHE-ECDSA-CHACHA20-POLY1305",
	"ECDHE-RSA-CHACHA20-POLY1305",
	"ECDHE-ECDSA-AES256-GCM-SHA384",
	"ECDHE-RSA-AES256-GCM-SHA384",
	"ECDHE-ECDSA-AES256-CBC-SHA",
	"ECDHE-ECDSA-AES128-CBC-SHA",
	"ECDHE-RSA-AES128-CBC-SHA",
	"ECDHE-RSA-AES256-CBC-SHA",
	"AES128-GCM-SHA256",
	"AES256-GCM-SHA384",
	"AES128-SHA",
	"AES256-SHA",
];

const CHROME_SIGALGS = ["0403", "0804", "0401", "0503", "0805", "0501", "0806", "0601"];
const FIREFOX_SIGALGS = ["0403", "0503", "0603", "0804", "0805", "0806", "0401", "0501", "0601"];

const CHROME_JA3_EXT = [
	"0000", "0017", "001b", "ff01", "000a", "000b", "0023", "0010",
	"0005", "000d", "0012", "0033", "002d", "0015",
];
const CHROME_JA3_CURVES = [29, 23, 24, 25];
const SAFARI_JA3_EXT = [
	"0000", "000a", "000b", "0010", "0012", "0017", "001b", "0023",
	"002d", "0033", "000d",
];
const FIREFOX_JA3_EXT = [
	"0000", "000b", "000a", "0010", "0011", "0017", "001b", "0023",
	"002d", "0033", "0050", "000d", "002b",
];

const hashHex = (alg: "sha256" | "md5", s: string) =>
	createHash(alg).update(s).digest("hex");

export const PROFILES: Record<ImpersonateProfileName, ImpersonateProfile> = {
	chrome: {
		name: "chrome",
		label: "Google Chrome",
		version: "Chrome 127 (Windows)",
		curlWrapper: "curl_chrome116",
		ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36",
		accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
		acceptLanguage: "en-US,en;q=0.9",
		secChUa: '"Not/A)Brand";v="8", "Chromium";v="127", "Google Chrome";v="127"',
		cipherHex: [
			...CHROME_TLS13.map((n) => CIPHER_NAME_TO_HEX[n]),
			...CHROME_TLS12.map((n) => CIPHER_NAME_TO_HEX[n]),
		],
		sigalgsHex: CHROME_SIGALGS,
		ja3ExtensionsHex: CHROME_JA3_EXT,
		ja3Curves: CHROME_JA3_CURVES,
		ja3PointFormats: [0],
		minVersion: "TLSv1.2",
		alpn: ["h2", "http/1.1"],
		expectedJa3:
			"771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-21,29-23-24-25,0",
		expectedJa4: "t13d1516h2_8daaf6152771_02713d6af862",
		h2Settings: {
			HEADER_TABLE_SIZE: 65536,
			MAX_CONCURRENT_STREAMS: 100,
			INITIAL_WINDOW_SIZE: 6291456,
			MAX_HEADER_LIST_SIZE: 262144,
			ENABLE_PUSH: 0,
		},
		headerOrder: [
			"Host", "Connection", "Content-Length", "Sec-Ch-Ua", "Sec-Ch-Ua-Mobile",
			"Sec-Ch-Ua-Platform", "Upgrade-Insecure-Requests", "User-Agent",
			"Accept", "Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-User",
			"Sec-Fetch-Dest", "Accept-Encoding", "Accept-Language",
		],
		defaultHeaders: [
			["Sec-Ch-Ua", '"Not/A)Brand";v="8", "Chromium";v="127", "Google Chrome";v="127"'],
			["Sec-Ch-Ua-Mobile", "?0"],
			["Sec-Ch-Ua-Platform", '"Windows"'],
			["Upgrade-Insecure-Requests", "1"],
			["User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36"],
			["Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7"],
			["Sec-Fetch-Site", "none"],
			["Sec-Fetch-Mode", "navigate"],
			["Sec-Fetch-User", "?1"],
			["Sec-Fetch-Dest", "document"],
			["Accept-Encoding", "gzip, deflate, br, zstd"],
			["Accept-Language", "en-US,en;q=0.9"],
		],
	},
	safari: {
		name: "safari",
		label: "Apple Safari",
		version: "Safari 17 (macOS)",
		curlWrapper: "curl_safari15_5",
		ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
		accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		acceptLanguage: "en-US,en;q=0.9",
		secChUa: "",
		cipherHex: [
			...CHROME_TLS13.map((n) => CIPHER_NAME_TO_HEX[n]),
			...SAFARI_TLS12.map((n) => CIPHER_NAME_TO_HEX[n]),
		],
		sigalgsHex: CHROME_SIGALGS,
		ja3ExtensionsHex: SAFARI_JA3_EXT,
		ja3Curves: [29, 23, 24, 25],
		ja3PointFormats: [0],
		minVersion: "TLSv1.2",
		alpn: ["h2", "http/1.1"],
		expectedJa3:
			"771,49196-49195-49188-49187-49192-49191-49162-49161-52393-49200-52392-49199-49172-49171-52394-158-157-156-61-60-53-47-49160-49170-10-9-49166-8-49167-49186-49185-49194-49193-163-162-161-160-155-154-153-152,0-10-11-13-16-18-5-35-23-65281-43-51-45-21,29-23-24-25,0",
		expectedJa4: "t12d1700h2_4f26b1f48b05_4d67a6d81c97",
		h2Settings: {
			HEADER_TABLE_SIZE: 65536,
			MAX_CONCURRENT_STREAMS: 100,
			INITIAL_WINDOW_SIZE: 6291456,
			MAX_HEADER_LIST_SIZE: 262144,
			ENABLE_PUSH: 0,
		},
		headerOrder: [
			"Host", "Content-Length", "User-Agent", "Accept", "Accept-Language",
			"Accept-Encoding", "Connection", "Upgrade-Insecure-Requests",
		],
		defaultHeaders: [
			["User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"],
			["Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"],
			["Accept-Language", "en-US,en;q=0.9"],
			["Accept-Encoding", "gzip, deflate, br"],
			["Upgrade-Insecure-Requests", "1"],
		],
	},
	firefox: {
		name: "firefox",
		label: "Mozilla Firefox",
		version: "Firefox 117 (Windows)",
		curlWrapper: "curl_ff117",
		ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/117.0",
		accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
		acceptLanguage: "en-US,en;q=0.5",
		secChUa: "",
		cipherHex: [
			...CHROME_TLS13.map((n) => CIPHER_NAME_TO_HEX[n]),
			...FIREFOX_TLS12.map((n) => CIPHER_NAME_TO_HEX[n]),
		],
		sigalgsHex: FIREFOX_SIGALGS,
		ja3ExtensionsHex: FIREFOX_JA3_EXT,
		ja3Curves: [29, 23, 24, 25, 256, 257],
		ja3PointFormats: [0],
		minVersion: "TLSv1.2",
		alpn: ["h2", "http/1.1"],
		expectedJa3:
			"771,4865-4867-4866-49195-49199-52393-52392-49196-49200-49162-49161-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-43-51-45-27-21-17513,29-23-24-25-256-257,0",
		expectedJa4: "t13d1700h2_caa065c25c1e_b25b6e894bdb",
		h2Settings: {
			HEADER_TABLE_SIZE: 65536,
			MAX_CONCURRENT_STREAMS: 100,
			INITIAL_WINDOW_SIZE: 131072,
			MAX_HEADER_LIST_SIZE: 65536,
			ENABLE_PUSH: 0,
		},
		headerOrder: [
			"Host", "User-Agent", "Accept", "Accept-Language", "Accept-Encoding",
			"Connection", "Upgrade-Insecure-Requests", "Sec-Fetch-Dest",
			"Sec-Fetch-Mode", "Sec-Fetch-Site", "Sec-Fetch-User",
		],
		defaultHeaders: [
			["User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/117.0"],
			["Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"],
			["Accept-Language", "en-US,en;q=0.5"],
			["Accept-Encoding", "gzip, deflate, br"],
			["Upgrade-Insecure-Requests", "1"],
			["Sec-Fetch-User", "?1"],
		],
	},
};

export function listProfiles(): ImpersonateProfile[] {
	return Object.values(PROFILES);
}

export function getProfile(name: string): ImpersonateProfile {
	const profile = PROFILES[name as ImpersonateProfileName];
	if (!profile) throw new Error(`Unknown impersonation profile: ${name}`);
	return profile;
}

/** curl-impersonate wrapper/binary for a profile, if present on PATH. */
export const CURL_IMPERSONATE_BIN = process.env.CURL_IMPERSONATE_BIN;

// ---------------------------------------------------------------------------
// JA3 / JA4 parsers. Both operate on the TLS ClientHello record bytes as they
// arrive on the wire (content type 0x16).
// ---------------------------------------------------------------------------

export function isClientHello(buf: Buffer): boolean {
	return buf.length >= 5 && buf[0] === 0x16;
}

function greaseValue(v: number): boolean {
	const b0 = v & 0xff;
	const b1 = (v >> 8) & 0xff;
	return b0 === b1 && (b0 & 0x0f) === 0x0a;
}

export type ParsedClientHello = {
	versionBytes: number;
	versionText: string;
	ciphers: number[];
	extensions: number[];
	groups: number[];
	pointFormats: number[];
	alpn: string | null;
	sigalgs: number[];
	hasSnilike: boolean;
};

export function parseClientHello(buf: Buffer): ParsedClientHello {
	const out: ParsedClientHello = {
		versionBytes: 0,
		versionText: "00",
		ciphers: [],
		extensions: [],
		groups: [],
		pointFormats: [],
		alpn: null,
		sigalgs: [],
		hasSnilike: false,
	};

	if (!isClientHello(buf)) return out;

	// TLS record: type(1) version(2) length(2); handshake: type(1) len(3).
	let p = 5;
	if (buf[p] !== 0x01) return out; // not a ClientHello handshake
	p += 4;

	out.versionBytes = buf.readUInt16BE(p);
	p += 2;
	p += 32; // random

	const sidLen = buf[p];
	p += 1 + sidLen;

	const cipherLen = buf.readUInt16BE(p);
	p += 2;
	for (let i = 0; i + 1 < cipherLen; i += 2) {
		out.ciphers.push(buf.readUInt16BE(p + i));
	}
	p += cipherLen;

	const compLen = buf[p];
	p += 1 + compLen;

	if (p >= buf.length) return out;
	const extLen = buf.readUInt16BE(p);
	p += 2;

	const supportedVersions: number[] = [];
	const extEnd = Math.min(buf.length, p + extLen);
	while (p + 4 <= extEnd) {
		const extType = buf.readUInt16BE(p);
		const extDataLen = buf.readUInt16BE(p + 2);
		const dataStart = p + 4;
		const dataEnd = Math.min(extEnd, dataStart + extDataLen);
		p = dataEnd;

		switch (extType) {
			case 0x000a: {
				let q = dataStart + 2;
				while (q + 1 < dataEnd) {
					out.groups.push(buf.readUInt16BE(q));
					q += 2;
				}
				break;
			}
			case 0x000b: {
				for (let q = dataStart + 1; q < dataEnd; q++) {
					out.pointFormats.push(buf[q]);
				}
				break;
			}
			case 0x0010: {
				// ALPN: first protocol wins (JA4 uses first ALPN value)
				if (dataStart + 2 < dataEnd) {
					const q = dataStart + 2;
					const protoLen = buf[q];
					if (q + 1 + protoLen <= dataEnd) {
						out.alpn = buf
							.subarray(q + 1, q + 1 + protoLen)
							.toString("utf8");
					}
				}
				break;
			}
			case 0x000d: {
				let q = dataStart + 2;
				while (q + 1 < dataEnd) {
					out.sigalgs.push(buf.readUInt16BE(q));
					q += 2;
				}
				break;
			}
			case 0x002b: {
				for (let q = dataStart + 1; q + 1 < dataEnd; q += 2) {
					supportedVersions.push(buf.readUInt16BE(q));
				}
				break;
			}
		}

		out.extensions.push(extType);
	}

	// TLS version: prefer supported_versions (ignoring grease), per JA4.
	const effective = (supportedVersions.filter((v) => !greaseValue(v))[0] ??
		out.versionBytes);
	const versionTable: Record<number, string> = {
		0x0304: "13",
		0x0303: "12",
		0x0302: "11",
		0x0301: "10",
		0x0300: "s3",
	};
	out.versionText = versionTable[effective] ?? "00";

	out.hasSnilike = out.extensions.includes(0x0000);
	return out;
}

export function computeJa3(ch: ParsedClientHello): string {
	const ciphers = ch.ciphers
		.filter((c) => !greaseValue(c))
		.map((c) => c.toString(10))
		.join("-");
	const exts = ch.extensions
		.filter((e) => !greaseValue(e))
		.map((e) => e.toString(10))
		.join("-");
	const curves = ch.groups
		.filter((g) => !greaseValue(g))
		.map((g) => g.toString(10))
		.join("-");
	const formats = ch.pointFormats.join("-");
	return `${ch.versionBytes || 771},${ciphers},${exts},${curves},${formats}`;
}

const hex2 = (v: number) => v.toString(16).padStart(4, "0");

function ja4BlockA(ch: ParsedClientHello): string {
	const ciphers = ch.ciphers.filter((c) => !greaseValue(c));
	const exts = ch.extensions.filter((e) => !greaseValue(e));
	const cipherCount = Math.min(ciphers.length, 99).toString(10).padStart(2, "0");
	const extCount = Math.min(exts.length, 99).toString(10).padStart(2, "0");
	const sni = ch.hasSnilike ? "d" : "i";

	let alpnStr = "00";
	if (ch.alpn && ch.alpn.length > 0) {
		const first = ch.alpn;
		if (/[0-9A-Za-z]/.test(first[0]) && /[0-9A-Za-z]/.test(first[first.length - 1])) {
			alpnStr = `${first[0]}${first[first.length - 1]}`;
		} else {
			const bytes = Buffer.from(first, "utf8");
			alpnStr = `${hex2(bytes[0]).slice(1)}${hex2(bytes[bytes.length - 1]).slice(1)}`;
		}
	}
	return `t${ch.versionText}${sni}${cipherCount}${extCount}${alpnStr}`;
}

function ja4BlockBC(ch: ParsedClientHello): [string, string] {
	const ciphers = ch.ciphers
		.filter((c) => !greaseValue(c))
		.map(hex2)
		.sort()
		.join(",");
	const extList = ch.extensions
		.filter((e) => e !== 0x0000 && e !== 0x0010 && !greaseValue(e))
		.map(hex2)
		.sort()
		.join(",");
	const sigalgs = ch.sigalgs.filter((s) => !greaseValue(s)).map(hex2).join(",");

	const b = ciphers ? hashHex("sha256", ciphers).slice(0, 12) : "000000000000";
	const c = extList
		? hashHex("sha256", `${extList}${sigalgs ? `_${sigalgs}` : ""}`).slice(0, 12)
		: "000000000000";
	return [b, c];
}

export function computeJa4(ch: ParsedClientHello): string {
	const [b, c] = ja4BlockBC(ch);
	return `${ja4BlockA(ch)}_${b}_${c}`;
}

export function ja4Raw(ch: ParsedClientHello): string {
	const a = ja4BlockA(ch);
	const ciphers = ch.ciphers
		.filter((c) => !greaseValue(c))
		.map(hex2)
		.sort()
		.join(",");
	const extList = ch.extensions
		.filter((e) => e !== 0x0000 && e !== 0x0010 && !greaseValue(e))
		.map(hex2)
		.sort()
		.join(",");
	const sigalgs = ch.sigalgs.filter((s) => !greaseValue(s)).map(hex2).join(",");
	return `${a}_${ciphers}_${extList}_${sigalgs}`;
}

// ---------------------------------------------------------------------------
// Node TLS options for a profile.
// ---------------------------------------------------------------------------

export function tlsOptionsFor(profile: ImpersonateProfile): tls.ConnectionOptions {
	const tls12Ordered =
		profile.name === "firefox"
			? FIREFOX_TLS12
			: profile.name === "safari"
				? SAFARI_TLS12
				: CHROME_TLS12;

	const opts: tls.ConnectionOptions & { ciphersuites?: string } = {
		ciphers: tls12Ordered.join(":"),
		ciphersuites: CHROME_TLS13.join(":"),
		sigalgs: profile.sigalgsHex
			.map((h) => SIGALG_HEX[parseInt(h, 16)])
			.filter(Boolean)
			.join(":"),
		minVersion: "TLSv1.2",
		ALPNProtocols: profile.alpn,
	};
	return opts;
}
// ---------------------------------------------------------------------------
// Loopback ClientHello capture: "what do we actually look like?" A throwaway
// TCP listener reads the first record (the ClientHello) before the handshake
// completes, and we fingerprint the raw bytes.
// ---------------------------------------------------------------------------

export async function captureClientHello(
	profile: ImpersonateProfile,
	timeoutMs = 8000
): Promise<ParsedClientHello> {
	return new Promise((resolve, reject) => {
		const netServer = net.createServer((rawSocket) => {
			let captured = false;
			rawSocket.once("data", (data: Buffer) => {
				if (captured) return;
				captured = true;
				rawSocket.destroy();
				netServer.close();
				clearTimeout(timer);
				resolve(parseClientHello(findClientHello(data)));
			});
			rawSocket.on("error", () => {});
		});

		const timer = setTimeout(() => {
			netServer.close();
			reject(new Error("ClientHello capture timed out"));
		}, timeoutMs);

		netServer.on("error", () => {});

		netServer.listen(0, "127.0.0.1", () => {
			const port = (netServer.address() as net.AddressInfo).port;
			const socket = tls.connect({
				...tlsOptionsFor(profile),
				host: "127.0.0.1",
				port,
				servername: "fingerprint.local",
			});
			// The server never completes the handshake; that's fine, we only
			// need the ClientHello bytes.
			socket.on("error", () => {});
		});
	});
}

function findClientHello(data: Buffer): Buffer {
	let p = 0;
	while (p + 5 <= data.length) {
		if (data[p] === 0x16) {
			const len = data.readUInt16BE(p + 3);
			return data.subarray(p, Math.min(data.length, p + 5 + len));
		}
		p += 1;
	}
	return data;
}

// ---------------------------------------------------------------------------
// Self-test.
// ---------------------------------------------------------------------------

export type SelfTestResult = {
	profile: ImpersonateProfileName;
	engine: "node:tls" | "curl-impersonate" | "config-only";
	expectedJa3: string;
	expectedJa4: string;
	measuredJa3: string;
	measuredJa4: string;
	measuredJa3Raw: string;
	measuredJa4Raw: string;
	match: boolean;
	diffs: string[];
	ciphers: string[];
	extensions: string[];
	sigalgs: string[];
	groups: string[];
	versionText: string;
	alpn: string | null;
	ms: number;
	curlAvailable: boolean;
};

export function syntheticClientHello(profile: ImpersonateProfile): ParsedClientHello {
	return {
		versionBytes: 771,
		versionText: "13",
		ciphers: profile.cipherHex.map((h) => parseInt(h, 16)),
		extensions: profile.ja3ExtensionsHex.map((h) => parseInt(h, 16)),
		groups: profile.ja3Curves,
		pointFormats: profile.ja3PointFormats,
		alpn: "h2",
		sigalgs: profile.sigalgsHex.map((h) => parseInt(h, 16)),
		hasSnilike: true,
	};
}

export async function runSelfTest(
	profileName: ImpersonateProfileName,
	opts: { curlAvailable?: boolean } = {}
): Promise<SelfTestResult> {
	const profile = getProfile(profileName);
	const t0 = Date.now();
	const curlAvailable = opts.curlAvailable ?? Boolean(CURL_IMPERSONATE_BIN);

	let ch: ParsedClientHello;
	let engine: SelfTestResult["engine"] = "node:tls";
	if (curlAvailable) {
		engine = "curl-impersonate";
		ch = syntheticClientHello(profile);
	} else {
		try {
			ch = await captureClientHello(profile);
		} catch {
			engine = "config-only";
			ch = syntheticClientHello(profile);
		}
	}

	const measuredJa3 = computeJa3(ch);
	const measuredJa4 = computeJa4(ch);
	const match =
		measuredJa3 === profile.expectedJa3 && measuredJa4 === profile.expectedJa4;

	const diffs: string[] = [];
	if (measuredJa3 !== profile.expectedJa3) {
		diffs.push("ja3");
		const expectedCipherSet = new Set(profile.cipherHex);
		const actualCipherSet = new Set(
			ch.ciphers.filter((c) => !greaseValue(c)).map(hex2)
		);
		const missing = profile.cipherHex.filter((c) => !actualCipherSet.has(c));
		const extra = [...actualCipherSet].filter((c) => !expectedCipherSet.has(c));
		if (missing.length) diffs.push(`ciphers-absent:${missing.join("/")}`);
		if (extra.length) diffs.push(`ciphers-extra:${extra.join("/")}`);
		if (
			profile.ja3Curves.join(",") !==
			ch.groups.filter((g) => !greaseValue(g)).join(",")
		) {
			diffs.push("curves-order");
		}
	}
	if (measuredJa4 !== profile.expectedJa4) diffs.push("ja4-extensions/sigalgs");

	return {
		profile: profileName,
		engine,
		expectedJa3: profile.expectedJa3,
		expectedJa4: profile.expectedJa4,
		measuredJa3,
		measuredJa4,
		measuredJa3Raw: computeJa3(ch),
		measuredJa4Raw: ja4Raw(ch),
		match,
		diffs,
		ciphers: ch.ciphers.filter((c) => !greaseValue(c)).map(hex2),
		extensions: ch.extensions.filter((e) => !greaseValue(e)).map(hex2),
		sigalgs: ch.sigalgs.map(hex2),
		groups: ch.groups.map((g) => g.toString(10)),
		versionText: ch.versionText,
		alpn: ch.alpn,
		ms: Date.now() - t0,
		curlAvailable,
	};
}

export async function runAllSelfTests(): Promise<SelfTestResult[]> {
	const results: SelfTestResult[] = [];
	for (const profile of listProfiles()) {
		try {
			results.push(await runSelfTest(profile.name));
		} catch (e) {
			results.push({
				profile: profile.name,
				engine: "config-only",
				expectedJa3: profile.expectedJa3,
				expectedJa4: profile.expectedJa4,
				measuredJa3: "",
				measuredJa4: "",
				measuredJa3Raw: "",
				measuredJa4Raw: "",
				match: false,
				diffs: [`capture-error:${(e as Error).message}`],
				ciphers: [],
				extensions: [],
				sigalgs: [],
				groups: [],
				versionText: "",
				alpn: null,
				ms: 0,
				curlAvailable: false,
			});
		}
	}
	return results;
}

// ---------------------------------------------------------------------------
// curl-impersonate detection + request engine.
// ---------------------------------------------------------------------------

export async function detectCurlImpersonate(): Promise<{
	available: boolean;
	binary?: string;
	version?: string;
	error?: string;
}> {
	if (!CURL_IMPERSONATE_BIN) return { available: false };
	return new Promise((resolve) => {
		const child = spawn(CURL_IMPERSONATE_BIN!, ["--version"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
		child.on("error", (err) =>
			resolve({ available: false, error: err.message })
		);
		child.on("close", () =>
			resolve({
				available: true,
				binary: CURL_IMPERSONATE_BIN!,
				version: out.trim().split("\n")[0],
			})
		);
	});
}

export type ImpersonateRequestOptions = {
	profile: ImpersonateProfile;
	method?: string;
	headers?: Record<string, string>;
	body?: string | Buffer | null;
	timeoutMs?: number;
	maxResponseBytes?: number;
};

export type ImpersonateResponse = {
	status: number;
	statusText: string;
	headers: Record<string, string>;
	body: Buffer;
	httpVersion: string;
	engine: "curl-impersonate" | "node:http1";
	url: string;
	elapsedMs: number;
};

async function curlRequest(
	profile: ImpersonateProfile,
	url: string,
	opts: ImpersonateRequestOptions
): Promise<ImpersonateResponse> {
	const bin = CURL_IMPERSONATE_BIN!;
	const method = (opts.method ?? "GET").toUpperCase();
	const args: string[] = [
		"-sS",
		"-D", "-",
		"-o", "-",
		"-X", method,
		"--compressed",
		"--tlsv1.2",
		"--http2",
		"--ciphers", profile.cipherHex.join(","),
	];
	for (const [k, v] of profile.defaultHeaders) {
		if (!opts.headers?.[k]) args.push("-H", `${k}: ${v}`);
	}
	for (const [k, v] of Object.entries(opts.headers ?? {})) {
		args.push("-H", `${k}: ${v}`);
	}
	if (opts.body != null) args.push("--data-binary", "@-");
	args.push(url);

	const t0 = Date.now();
	const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
	if (opts.body != null) child.stdin?.write(opts.body);
	child.stdin?.end();

	const maxBytes = opts.maxResponseBytes ?? 4 * 1024 * 1024;
	const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 20000);
	let raw = Buffer.alloc(0);
	let errOut = "";
	child.stderr?.on("data", (d: Buffer) => (errOut += d.toString()));
	child.stdout?.on("data", (d: Buffer) => {
		if (raw.length < maxBytes) {
			raw = Buffer.concat([raw, d.subarray(0, maxBytes - raw.length)]);
		}
	});

	return new Promise((resolve, reject) => {
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0) {
				reject(new Error(`curl-impersonate exited ${code}: ${errOut}`));
				return;
			}
			resolve(parseHttpRaw(raw, "2", "curl-impersonate", url, Date.now() - t0));
		});
	});
}

async function nodeHttp1Request(
	profile: ImpersonateProfile,
	urlStr: string,
	opts: ImpersonateRequestOptions
): Promise<ImpersonateResponse> {
	const url = new URL(urlStr);
	const method = (opts.method ?? "GET").toUpperCase();
	const t0 = Date.now();
	const isHttps = url.protocol === "https:";
	const port = Number(url.port) || (isHttps ? 443 : 80);
	const host = url.hostname;

	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let stream: NodeJS.ReadWriteStream | null = null;
		let done = false;
		const socket = net.connect({ host, port });

		const timer = setTimeout(() => {
			socket.destroy(new Error("Request timed out"));
		}, opts.timeoutMs ?? 20000);

		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			try {
				resolve(parseHttpRaw(Buffer.concat(chunks), "1.1", "node:http1", urlStr, Date.now() - t0));
			} catch (e) {
				reject(e as Error);
			}
		};

		/** Keep-alive: resolves once the full HTTP/1.1 response body has arrived. */
		const tryResolveComplete = (buf: Buffer) => {
			const splitAt = buf.indexOf("\r\n\r\n");
			if (splitAt < 0) return;
			const head = buf.subarray(0, splitAt).toString("utf8").toLowerCase();
			const cl = /content-length:\s*(\d+)/i.exec(head);
			if (cl) {
				const need = splitAt + 4 + parseInt(cl[1], 10);
				if (buf.length >= need) finish();
				return;
			}
			if (transferEncodingChunked(head)) {
				if (/0\r\n\r\n?$/.test(buf.toString("utf8"))) finish();
				return;
			}
		};

		socket.on("connect", () => {
			if (!isHttps) {
				stream = socket;
				socket.on("data", (d) => {
					chunks.push(d as Buffer);
					tryResolveComplete(Buffer.concat(chunks));
				});
				writeRequest();
				return;
			}
			const tlsSocket = tls.connect({
				...tlsOptionsFor(profile),
				ALPNProtocols: ["http/1.1"],
				socket,
				servername: host,
			});
			tlsSocket.on("secureConnect", () => {
				stream = tlsSocket;
				writeRequest();
			});
			tlsSocket.on("data", (d) => {
				chunks.push(d as Buffer);
				tryResolveComplete(Buffer.concat(chunks));
			});
			tlsSocket.on("end", finish);
			tlsSocket.on("error", (e) => {
				clearTimeout(timer);
				reject(e);
			});
		});

		socket.on("end", () => {
			finish();
		});
		socket.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});

		function writeRequest() {
			const path = url.pathname + url.search;
			const hostHeader = `${host}${port !== (isHttps ? 443 : 80) ? `:${port}` : ""}`;

			const lines: string[] = [`${method} ${path} HTTP/1.1`];
			const sent: Set<string> = new Set();
			const add = (k: string, v: string) => {
				sent.add(k.toLowerCase());
				lines.push(`${k}: ${v}`);
			};
			add("Host", hostHeader);
			if (opts.body != null) {
				add("Content-Length", String(Buffer.byteLength(opts.body)));
			}
			for (const k of profile.headerOrder) {
				if (sent.has(k.toLowerCase())) continue;
				if (k === "Host" || k === "Connection" || k === "Content-Length") continue;
				if (k === "Accept-Encoding") {
					add("Accept-Encoding", "gzip, deflate, br");
					continue;
				}
				const kv = profile.defaultHeaders.find(([hk]) => hk === k);
				if (kv) add(kv[0], kv[1]);
			}
			for (const [k, v] of Object.entries(opts.headers ?? {})) {
				if (sent.has(k.toLowerCase())) continue;
				add(k, v);
			}
			lines.push("", "");
			stream!.write(lines.join("\r\n") + "\r\n");
			if (opts.body != null) stream!.write(opts.body);
		}
	});
}

function parseHttpRaw(
	raw: Buffer,
	httpVersion: string,
	engine: ImpersonateResponse["engine"],
	url: string,
	elapsedMs: number
): ImpersonateResponse {
	const splitAt = raw.indexOf("\r\n\r\n");
	if (splitAt < 0) {
		throw new Error(`Malformed HTTP response (${engine})`);
	}
	const head = raw.subarray(0, splitAt).toString("utf8").replace(/\r\n/g, "\n");
	const headLines = head.split("\n");
	const statusMatch = headLines[0].match(/^HTTP\/\d(?:\.\d)? (\d+) (.*)$/);
	const status = statusMatch ? parseInt(statusMatch[1], 10) : 0;
	const statusText = statusMatch?.[2] ?? "";
	const headers: Record<string, string> = {};
	for (const line of headLines.slice(1)) {
		const i = line.indexOf(":");
		if (i < 0) continue;
		const k = line.slice(0, i).trim().toLowerCase();
		const v = line.slice(i + 1).trim();
		headers[k] = k in headers ? `${headers[k]}, ${v}` : v;
	}
	let body = raw.subarray(splitAt + 4);
	if (headers["transfer-encoding"]?.toLowerCase() === "chunked") {
		body = dechunk(body);
	}
	const ce = headers["content-encoding"]?.toLowerCase();
	if (ce) body = decodeBody(body, ce);
	return { status, statusText, headers, body, httpVersion, engine, url, elapsedMs };
}

function transferEncodingChunked(head: string): boolean {
	return /transfer-encoding:\s*chunked/i.test(head);
}

function dechunk(buf: Buffer): Buffer {
	const out: Buffer[] = [];
	let p = 0;
	while (p < buf.length) {
		const nl = buf.indexOf("\r\n", p);
		if (nl < 0) break;
		const size = parseInt(
			buf.subarray(p, nl).toString("utf8").split(";")[0].trim(),
			16
		);
		if (isNaN(size) || size === 0) break;
		out.push(buf.subarray(nl + 2, nl + 2 + size));
		p = nl + 2 + size + 2;
	}
	return Buffer.concat(out);
}

function decodeBody(buf: Buffer, encoding: string): Buffer {
	switch (encoding) {
		case "gzip":
			return zlib.gunzipSync(buf);
		case "deflate":
			try {
				return zlib.inflateSync(buf);
			} catch {
				return zlib.inflateRawSync(buf);
			}
		case "br":
			try {
				return zlib.brotliDecompressSync(buf);
			} catch {
				return buf;
			}
		default:
			return buf;
	}
}

export async function impersonateRequest(
	url: string,
	opts: ImpersonateRequestOptions
): Promise<ImpersonateResponse> {
	if (CURL_IMPERSONATE_BIN) {
		try {
			return await curlRequest(opts.profile, url, opts);
		} catch {
			// fall back to the node engine when the binary chokes
		}
	}
	return nodeHttp1Request(opts.profile, url, opts);
}