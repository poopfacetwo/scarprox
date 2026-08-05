import {
	detectApiResponse,
	semanticDatasetKey,
} from "@/shared/semantic";
import type {
	ScramjetFetchHandler,
	ScramjetFetchParsed,
	ScramjetFetchResponse,
} from "./index";
import { ScramjetHeaders } from "@/shared";

type InterceptedResponse = {
	headers: Record<string, string>;
	status: number;
	statusText: string;
};

// ---------------------------------------------------------------------------
// Semantic cache (in-memory, survives the request lifecycle)
// ---------------------------------------------------------------------------

const semanticCache = new Map<string, { body: string; headers: Record<string, string> }>();
const MAX_CACHE_ENTRIES = 64;

export function getSemanticCache(key: string): { body: string; headers: Record<string, string> } | undefined {
	return semanticCache.get(key);
}

export function setSemanticCache(key: string, body: string, headers: Record<string, string>): void {
	if (semanticCache.size >= MAX_CACHE_ENTRIES) {
		const firstKey = semanticCache.keys().next().value;
		if (firstKey !== undefined) semanticCache.delete(firstKey);
	}
	semanticCache.set(key, { body, headers });
}

export function clearSemanticCache(): void {
	semanticCache.clear();
}

// ---------------------------------------------------------------------------
// Body reading
// ---------------------------------------------------------------------------

async function bodyToString(body: unknown): Promise<string | null> {
	if (typeof body === "string") return body;
	if (body instanceof ArrayBuffer) {
		return new TextDecoder().decode(body);
	}
	if (body instanceof Uint8Array) {
		return new TextDecoder().decode(body);
	}
	if (body instanceof ReadableStream) {
		const reader = body.getReader();
		const chunks: Uint8Array[] = [];
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const combined = new Uint8Array(
			chunks.reduce((acc, chunk) => acc + chunk.length, 0)
		);
		let offset = 0;
		for (const chunk of chunks) {
			combined.set(chunk, offset);
			offset += chunk.length;
		}
		return new TextDecoder().decode(combined);
	}
	return null;
}

// ---------------------------------------------------------------------------
// LLM report channel
// ---------------------------------------------------------------------------

export type SemanticReport = {
	url: string;
	datasetKey: string;
	apiKind: "json" | "graphql";
	data: unknown;
	sample: string;
};

let reportHandler: ((report: SemanticReport) => void) | null = null;

export function setSemanticReportHandler(fn: ((report: SemanticReport) => void) | null): void {
	reportHandler = fn;
}

function reportSemanticHit(report: SemanticReport): void {
	if (!reportHandler) return;
	try {
		reportHandler(report);
	} catch {}
}

// ---------------------------------------------------------------------------
// Main interception
// ---------------------------------------------------------------------------

export async function maybeInterceptApiResponse(
	handler: ScramjetFetchHandler,
	parsed: ScramjetFetchParsed,
	response: ScramjetFetchResponse
): Promise<InterceptedResponse | null> {
	if (!handler.context.config.flags.semanticUI) return null;

	const contentType = response.headers.get("content-type");
	const apiKind = detectApiResponse({
		contentType,
		url: parsed.url.href,
		method: parsed.fetchMode ?? "cors",
	});

	if (!apiKind) return null;

	const bodyText = await bodyToString(response.body);
	if (!bodyText) return null;

	let data: unknown;
	try {
		data = JSON.parse(bodyText);
	} catch {
		return null;
	}

	const datasetKey = semanticDatasetKey(data, parsed.url.href);
	const cacheKey = `${parsed.url.href}\x00${datasetKey}`;

	// Check semantic cache first for zero-shot execution
	const cached = getSemanticCache(cacheKey);
	if (cached) {
		return {
			headers: cached.headers,
			status: cached.headers["x-scramjet-status"] ? parseInt(cached.headers["x-scramjet-status"], 10) : 200,
			statusText: cached.headers["x-scramjet-status-text"] ?? "OK",
		};
	}

	// Report the hit so the embedding app can generate a view via LLM
	const sample = bodyText.length > 5000 ? bodyText.slice(0, 5000) : bodyText;
	reportSemanticHit({
		url: parsed.url.href,
		datasetKey,
		apiKind,
		data,
		sample,
	});

	// Generate a fallback skeleton while waiting for the LLM-generated view
	const skeleton = generateSkeleton(data, apiKind, parsed.url.origin, datasetKey, bodyText);

	return {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"x-scramjet-semantic": "intercepted",
			"x-scramjet-dataset-key": datasetKey,
			"x-scramjet-api-kind": apiKind,
			"x-scramjet-status": "200",
			"x-scramjet-status-text": "OK",
		},
		status: 200,
		statusText: "OK",
	};
}

function generateSkeleton(
	data: unknown,
	kind: "json" | "graphql",
	origin: string,
	datasetKey: string,
	rawBody: string
): string {
	const encodedData = JSON.stringify(data);
	const encodedKey = encodeURIComponent(datasetKey);
	const encodedOrigin = encodeURIComponent(origin);
	const encodedKind = encodeURIComponent(kind);
	const encodedRaw = encodeURIComponent(rawBody.slice(0, 10_000));

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Semantic UI — ${escapeHtml(datasetKey)}</title>
<script>window.__SEMANTIC_DATASET__=${encodedData};</script>
<script>window.__SEMANTIC_ORIGIN__=${encodedOrigin};</script>
<script>window.__SEMANTIC_KEY__=${encodedKey};</script>
<script>window.__SEMANTIC_KIND__=${encodedKind};</script>
<script>window.__SEMANTIC_RAW__=${encodedRaw};</script>
</head>
<body>
<div id="semantic-root"></div>
<script src="/scram/scramjet-utils.js"></script>
<script>
(function() {
	var data = window.__SEMANTIC_DATASET__;
	var root = document.getElementById('semantic-root');
	if (!root) return;
	var h = htm.h;
	var preact = window.preact;
	if (!preact || !h) {
		root.textContent = 'Semantic UI: runtime not available';
		return;
	}
	var render = preact.render;
	var useState = preact.hooks.useState;
	function ApiView(props) {
		var expanded = useState(false);
		var showRaw = expanded[0];
		var setShowRaw = expanded[1];
		return h('div', { className: 'semantic-api-view' },
			h('pre', { className: 'semantic-api-data' }, JSON.stringify(props.data, null, 2)),
			h('button', { onClick: function() { setShowRaw(!showRaw); } }, showRaw ? 'Hide Raw' : 'Show Raw')
		);
	}
	render(h(ApiView, { data: data }), root);
})();
</script>
</body>
</html>`;
}

function escapeHtml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}