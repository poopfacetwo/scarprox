// Semantic UI reconstruction — pure helpers shared by the controller (API /
// JSON document interception) and the page-side client hook (generated views).
//
// Everything in this module is realm-agnostic: it runs in both the controller
// app realm and the proxied page realm, so it sticks to snapshot wrappers and
// has no I/O.

import { _URL, JSON_parse, JSON_stringify, String } from "@/shared/snapshot";

export type ApiKind = "json" | "graphql";

export type ApiDetectionInput = {
	/** Lowercased response `Content-Type` (may be null/empty for synthetic responses). */
	contentType: string | null;
	/** The (un-rewritten) request URL the response belongs to. */
	url: string;
	/** Request method, used to disambiguate GraphQL POSTs. */
	method?: string;
};

const JSON_CONTENT_TYPE = /json/;
const HTML_CONTENT_TYPE = /html/;

// `/graphql`, `/graphql?…`, `/graphql/…`, any path segment `graphql` and any
// `*.gql` / `*.graphql` path.
const GRAPHQL_PATH = /(^|\/)graphql([/?#]|$)|\.(gql|graphql)([/?#]|$)/i;
// A path segment that looks API-ish: /api/…, /rest/v1/…, /…/json/…, *.json
const API_PATH = /(^|\/)(api|rest|json)([/?#]|$)|\.json([/?#]|$)/i;

/**
 * Classify a response as an "API payload" worth a generated UI.
 *
 * The response Content-Type is authoritative: anything JSON-shaped wins.
 * Otherwise (absent / opaque type) fall back to the URL shape, but never
 * hijack responses that answered with HTML.
 */
export function detectApiResponse(input: ApiDetectionInput): ApiKind | null {
	const ct = (input.contentType ?? "").toLowerCase();
	if (JSON_CONTENT_TYPE.test(ct)) return "json";
	if (HTML_CONTENT_TYPE.test(ct)) return null;

	let path: string;
	try {
		path = new _URL(input.url).pathname;
	} catch {
		return null;
	}

	if (GRAPHQL_PATH.test(path)) return "graphql";
	if (API_PATH.test(path)) return "json";
	return null;
}

/**
 * Deterministic cache key for a generated view. Two payloads that produce the
 * same key come from the same origin and canonical-equal content (object key
 * order doesn't matter), so a cached generated UI can be replayed without
 * consulting the LLM again.
 */
export function semanticDatasetKey(data: unknown, url: string): string {
	const origin = url.split("/").slice(0, 3).join("/");
	const seed = `${origin}\x00${canonicalJson(data)}`;
	return fnv1a32(seed).toString(36);
}

/**
 * Stable, key-sorted JSON encoding. Recursive key ordering makes the hash
 * invariant to object key insertion order (server serializers vary wildly),
 * so the same logical payload always maps to the same view.
 */
function canonicalJson(value: unknown): string {
	if (value === null) return "null";
	switch (typeof value) {
		case "string":
		case "number":
		case "boolean":
			return JSON_stringify(value);
		case "undefined":
			return "null";
		case "object":
			break;
		default:
			return JSON_stringify(String(value));
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	}
	const keys = Object.keys(value as Record<string, unknown>).sort();
	if (keys.length === 0) return "{}";
	return (
		"{" +
		keys
			.map(
				(k) =>
					`${JSON_stringify(k)}:${canonicalJson(
						(value as Record<string, unknown>)[k]
					)}`
			)
			.join(",") +
		"}"
	);
}

/** FNV-1a 32-bit, implemented without any runtime globals (no Math.imul). */
function fnv1a32(input: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = mul32(hash, 0x01000193);
	}
	return hash >>> 0;
}

// 32-bit multiply that stays exact in JS doubles by splitting b into 16-bit
// lanes (a * bLo and the lane-carried terms each stay < 2^53).
function mul32(a: number, b: number): number {
	const bLo = b & 0xffff;
	const bHi = b >>> 16;
	const aLo = a & 0xffff;
	const aHi = a >>> 16;
	return (
		aLo * bLo +
		((aLo * bHi + aHi * bLo) & 0xffff) * 0x10000 +
		((aHi * bHi) & 0xffff) * 0x100000000
	) >>> 0;
}

/** Parse a JSON string that is guaranteed safe to embed inside an inline script. */
export function parseDatasetJson(json: string): unknown {
	try {
		return JSON_parse(json);
	} catch {
		return null;
	}
}