// Semantic UI reconstruction — controller side.
//
// When the `semanticUI` flag is enabled and a *navigation* (document or
// iframe) request turns out to be an API payload (JSON / GraphQL) instead of
// HTML, the raw JSON body is replaced by a generated viewer page:
//
//   1. the dataset is embedded up-front as `window.__SEMANTIC_DATASET__`,
//   2. the htm + Preact standalone runtime is inlined so generated views can
//      mount without any external assets,
//   3. the normal scramjet inject scripts are included, so the page-side
//      `semantic` hook can ask the embedding app for an LLM-generated TSX
//      view (compiled with SWC and cached by the dataset's semantic hash) and
//      mount it — falling back to a plain-DOM data viewer when no generated
//      view is available.
//
// Only the returned body is touched: subresource API calls and non-JSON
// responses always pass through untouched.

import { htmPreactRuntime } from "./semantic-runtime";
import {
	type ScramjetContext,
	detectApiResponse,
	flagEnabled,
	parseDatasetJson,
	semanticDatasetKey,
} from "@mercuryworkshop/scramjet";

const MAX_DATASET_BYTES = 2_000_000;
const STREAM_READ_GUARD = 512 * 1024;

export type SemanticWrapInput = {
	/** `data.destination` from the controller request RPC. */
	destination?: string;
	/** `data.rawUrl` */
	url: string;
	/** `data.method` */
	method?: string;
	contentType: string | null;
	status: number;
	statusText: string;
	body: unknown;
	/**
	 * The scramjet inject script tags (scramjet.js, compiled wasm shim, the
	 * controller.inject.js bundle and the inline bootstrap). Supplied by the
	 * controller for the frame in question via `getInjectScripts`.
	 */
	extraScripts: string[];
};

export type SemanticWrapResult = {
	body: string;
	status: number;
	statusText: string;
	headers: [string, string][];
};

export type SemanticWrapOutcome =
	| { wrapped: true; result: SemanticWrapResult }
	/**
	 * Not wrapped; the caller serves the original response. `buffered` is set
	 * only when the body source was already materialized (string / ArrayBuffer,
	 * a no-cost copy), so passing it through loses nothing.
	 */
	| { wrapped: false; buffered?: { text: string; truncated: boolean } };

/**
 * Try to convert an API document response into a generated semantic view.
 *
 * The body is only ever *consumed* (stream read) when the response type is
 * already JSON-aware; once read we always produce a shell so the caller never
 * returns a half-consumed stream. Non-destructively buffered bodies that turn
 * out not to parse fall back to the original response via `buffered`.
 */
export async function trySemanticWrap(
	context: ScramjetContext,
	input: SemanticWrapInput
): Promise<SemanticWrapOutcome> {
	if (input.destination !== "document" && input.destination !== "iframe") {
		return { wrapped: false };
	}
	if (input.status < 200 || input.status >= 300) {
		return { wrapped: false };
	}
	// Without the scramjet inject scripts there is nothing to render the view
	// with — prefer showing the raw JSON over a stuck splash page.
	if (input.extraScripts.length === 0) return { wrapped: false };

	try {
		if (!flagEnabled("semanticUI", context, new URL(input.url))) {
			return { wrapped: false };
		}
	} catch {
		return { wrapped: false };
	}

	const ct = (input.contentType ?? "").toLowerCase();
	const kind = detectApiResponse({
		contentType: ct,
		url: input.url,
		method: input.method,
	});
	if (!kind) return { wrapped: false };

	const isExplicitJson = /json/.test(ct) || kind === "graphql";
	// Never consume a stream we aren't sure is JSON — if it turns out to be
	// binary we can't un-read it and would corrupt the response.
	if (isStream(input.body) && !isExplicitJson) return { wrapped: false };

	const buffered = await bufferBody(
		input.body,
		MAX_DATASET_BYTES + STREAM_READ_GUARD
	);
	if (!buffered) return { wrapped: false };

	const truncated = buffered.byteLength > MAX_DATASET_BYTES;
	const text = decode(buffered.bytes);

	let dataset: unknown = null;
	let parseFailed = false;
	if (!truncated) {
		const parsed = parseDatasetJson(text);
		if (parsed !== null && typeof parsed === "object") {
			dataset = parsed;
		} else {
			parseFailed = true;
		}
	}

	// A stream was consumed (JSON-typed response): we must commit and serve
	// something. Show a raw-text shell rather than corrupting the response.
	if (parseFailed && buffered.fromStream) {
		return {
			wrapped: true,
			result: { ...rawTextResult(input, text, truncated), status: input.status, statusText: input.statusText },
		};
	}
	// Non-destructive case: not an API payload after all — pass through.
	if (parseFailed) {
		return { wrapped: false, buffered: { text, truncated } };
	}

	const meta = {
		kind,
		url: input.url,
		method: input.method ?? "GET",
		status: input.status,
		contentType: input.contentType ?? "",
		truncated,
		key: truncated
			? truncationKey(input.url, text)
			: semanticDatasetKey(dataset, input.url),
		generatedAt: new Date().toISOString(),
	};

	let datasetJson: string;
	if (!truncated) {
		datasetJson = JSON.stringify(dataset);
	} else {
		// Oversized payload: embed a trimmed sample and let the page show its
		// "payload too large" fallback instead of splashing megabytes inline.
		datasetJson = JSON.stringify({
			$truncated: true,
			sample: text.slice(0, 64 * 1024),
		});
	}

	return {
		wrapped: true,
		result: {
			body: assembleSemanticShell({
				kind,
				url: input.url,
				title: `${kind} view`,
				datasetJson,
				metaJson: JSON.stringify(meta),
				runtimeScript: htmPreactRuntime,
				extraScripts: input.extraScripts,
				status: input.status,
			}),
			status: input.status,
			statusText: input.statusText,
			headers: [
				["Content-Type", "text/html; charset=UTF-8"],
				["Cache-Control", "no-store"],
				["X-Semantic-UI", String(input.status)],
			],
		},
	};
}

function rawTextResult(
	input: SemanticWrapInput,
	text: string,
	truncated: boolean
): Omit<SemanticWrapResult, "status" | "statusText"> {
	const meta = {
		kind: "raw" as const,
		url: input.url,
		method: input.method ?? "GET",
		status: input.status,
		contentType: input.contentType ?? "",
		truncated,
		key: truncationKey(input.url, text),
		generatedAt: new Date().toISOString(),
		parseFailed: true,
	};
	return {
		body: assembleSemanticShell({
			kind: "raw",
			url: input.url,
			title: "raw response",
			datasetJson: JSON.stringify(null),
			metaJson: JSON.stringify(meta),
			runtimeScript: htmPreactRuntime,
			extraScripts: input.extraScripts,
			status: input.status,
		}),
		headers: [
			["Content-Type", "text/html; charset=UTF-8"],
			["Cache-Control", "no-store"],
			["X-Semantic-UI", String(input.status)],
		],
	};
}

function truncationKey(url: string, head: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < head.length; i++) {
		h ^= head.charCodeAt(i);
		h = (h * 0x01000193) >>> 0;
	}
	return `trunc-${url.split("/").slice(0, 3).join("/")}-${h.toString(36)}`;
}

function isStream(body: unknown): body is ReadableStream<Uint8Array> {
	return (
		body !== null &&
		typeof body === "object" &&
		typeof (body as { getReader?: unknown }).getReader === "function"
	);
}

async function bufferBody(
	body: unknown,
	cap: number
): Promise<
	{ bytes: Uint8Array; byteLength: number; fromStream: boolean } | null
> {
	if (typeof body === "string") {
		const bytes = new TextEncoder().encode(body);
		return { bytes, byteLength: bytes.byteLength, fromStream: false };
	}
	if (body instanceof ArrayBuffer) {
		const bytes = new Uint8Array(body);
		return { bytes, byteLength: bytes.byteLength, fromStream: false };
	}
	if (isStream(body)) {
		try {
			const reader = body.getReader();
			const chunks: Uint8Array[] = [];
			let total = 0;
			let truncated = false;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > cap) {
					truncated = true;
					break;
				}
				chunks.push(value);
			}
			try {
				await reader.cancel();
			} catch {}
			if (truncated) {
				const head = concat(chunks);
				return {
					bytes: head.length > cap ? head.subarray(0, cap) : head,
					byteLength: Math.min(head.length, cap) + 1,
					fromStream: true,
				};
			}
			const bytes = concat(chunks);
			return { bytes, byteLength: bytes.byteLength, fromStream: true };
		} catch {
			return null;
		}
	}
	return null;
}

function concat(chunks: Uint8Array[]): Uint8Array {
	const length = chunks.reduce((n, c) => n + c.byteLength, 0);
	const out = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function decode(bytes: Uint8Array): string {
	try {
		return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
	} catch {
		return Array.from(bytes)
			.map((b) => String.fromCharCode(b))
			.join("");
	}
}

/** Make a JSON string safe to embed inside an inline <script>. */
function jsSafe(json: string): string {
	return json
		.replace(/<\//g, "<\\/")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

/**
 * Pure HTML assembly for the semantic viewer shell. Exported separately so
 * the shell can be unit-tested without the (raw) runtime import.
 */
export function assembleSemanticShell(opts: {
	kind: string;
	url: string;
	title: string;
	datasetJson: string;
	metaJson: string;
	runtimeScript: string;
	extraScripts: string[];
	status: number;
}): string {
	const runtime = jsSafe(opts.runtimeScript);
	const scripts = opts.extraScripts.join("\n");

	return (
		"<!DOCTYPE html>\n" +
		'<html><head><meta charset="utf-8" />' +
		'<meta name="viewport" content="width=device-width, initial-scale=1" />' +
		`<title>${escapeHtml(opts.title)}</title>` +
		"<style>" +
		"html,body{margin:0;background:#0e1117;color:#dbe2ee;font:14px/1.55 'Segoe UI',system-ui,-apple-system,sans-serif}" +
		"a{color:#7aa2f7;text-decoration:none}a:hover{text-decoration:underline}" +
		"#semantic-root{min-height:100vh;padding:24px;max-width:1100px;margin:0 auto;box-sizing:border-box}" +
		".sj-top{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:16px}" +
		".sj-pill{font:600 12px/1 ui-monospace,monospace;color:#0e1117;background:#7aa2f7;border-radius:999px;padding:2px 10px;text-transform:uppercase;letter-spacing:.04em}" +
		".sj-url{font:12px/1.4 ui-monospace,monospace;color:#8a97ad;word-break:break-all}" +
		".sj-status{font:12px ui-monospace,monospace;color:#82aaff;background:#1a2234;border:1px solid #2a3550;border-radius:6px;padding:2px 8px}" +
		".sj-splash{display:grid;place-items:center;min-height:40vh;color:#8a97ad}" +
		".sj-splash b{color:#c8d3e8}" +
		".sj-fallback-wrap{margin-top:8px;border:1px solid #2a3550;border-radius:10px;background:#121826;overflow:hidden}" +
		".sj-fallback-raw{margin:0;padding:16px;max-height:70vh;overflow:auto;font:12px/1.5 ui-monospace,monospace;color:#b6c2d9;white-space:pre-wrap;word-break:break-word}" +
		".sj-details{margin:2px 0 0 0;border-left:2px solid #2a3550;padding-left:12px}" +
		".sj-summary{cursor:pointer;user-select:none;color:#c8d3e8}" +
		"</style>" +
		`<script>window.__SEMANTIC_DATASET__=${jsSafe(opts.datasetJson)};</script>` +
		`<script>window.__SEMANTIC_META__=${jsSafe(opts.metaJson)};</script>` +
		`<script>/* htm + Preact standalone runtime */\n${runtime}</script>` +
		`<script>window.__SEMANTIC_URL__=${jsSafe(JSON.stringify(opts.url))};</script>` +
		`${scripts}\n` +
		"</head><body>" +
		'<div id="semantic-root">' +
		'<div class="sj-splash">building view&hellip;</div>' +
		"</div>" +
		"</body></html>"
	);
}

function escapeHtml(text: string): string {
	return text.replace(/[<>&"']/g, (c) =>
		({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[c] ?? c)
	);
}