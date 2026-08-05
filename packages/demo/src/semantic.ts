// semantic.ts — Semantic UI Reconstruction (app side).
//
// Proxied frames that are viewing a raw JSON / GraphQL document (the
// controller wraps those in a semantic shell when the `semanticUI` flag is
// on) ask the app for a generated view over the `$scramjet$semantic$request`
// channel. This module:
//
//   1. builds a prompt from the dataset sample and asks the configured LLM
//      (Groq / OpenRouter) for a TypeScript + TSX data viewer,
//   2. compiles the reply to plain JS with SWC (wasm-web), configured for the
//      inline htm+Preact runtime the proxied page already carries,
//   3. replies with the compiled code, which the page caches in IndexedDB.
//
// Compiled views are also cached here (localStorage) keyed by the dataset's
// semantic hash, so repeat visits don't touch the LLM. Everything is gated by
// the same master AI switch as AI-heal — nothing is generated until a user
// enables it.

import initSwc, { transformSync } from "@swc/wasm-web";
import type { AiSettings } from "./store";
import {
	ProviderError,
	allKeys,
	callProvider,
	envDefaultModel,
	extractCode,
	DEFAULT_MODELS,
	maskKey,
	pushLog,
	shouldRotate,
} from "./ai";

const REQUEST = "$scramjet$semantic$request";
const RESPONSE = "$scramjet$semantic$response";
const CACHE_KEY = "flopy-demo-semantic-cache";
const APP_CACHE_MAX = 80;

type SemanticRequest = {
	id: string;
	key: string;
	url: string;
	meta: Record<string, unknown>;
	sample: string;
	requestedAt: number;
};

type CachedView = {
	key: string;
	code: string;
	url: string;
	model: string;
	ts: number;
};

let settingsProvider: (() => AiSettings | null) | null = null;

export function setupSemantic(opts: { getSettings: () => AiSettings | null }) {
	settingsProvider = opts.getSettings;
}

export function handleSemanticRequest(
	data: unknown,
	source: MessageEventSource | null
): void {
	if (!data || typeof data !== "object") return;
	const payload = (data as Record<string, unknown>)[REQUEST];
	if (!payload || typeof payload !== "object") return;
	if (!source || !("postMessage" in source)) return;

	const sink = source as unknown as Window;
	const req = payload as SemanticRequest;
	const settings = settingsProvider?.();
	if (!settings || !settings.enabled) {
		pushLog({
			type: "info",
			text: `Ignored semantic view request for ${req.url} — AI features are off.`,
		});
		sink.postMessage({ [RESPONSE]: { id: req.id, code: "", error: "disabled" } }, "*");
		return;
	}

	void (async () => {
		// App-side cache: the page already has its own IndexedDB, this one just
		// saves an LLM round-trip across browser/session boundaries.
		const cached = readAppCache(req.key);
		if (cached && cached.code) {
			pushLog({
				type: "ok",
				text: `Semantic view cache hit for ${req.url} (${cached.code.length} chars, model ${cached.model}).`,
			});
			sink.postMessage({ [RESPONSE]: { id: req.id, code: cached.code, error: null } }, "*");
			return;
		}

		const result = await generate(settings, req);
		if (result.ok) {
			writeAppCache({ key: req.key, code: result.code, url: req.url, model: result.model, ts: Date.now() });
			pushLog({
				type: "response",
				text: `Generated semantic view for ${req.url} — ${result.code.length} chars of TSX compiled via SWC (${result.model}).`,
			});
		} else {
			pushLog({
				type: "error",
				text: `Semantic view failed for ${req.url}: ${result.error}`,
			});
		}
		sink.postMessage(
			{
				[RESPONSE]: {
					id: req.id,
					code: result.ok ? result.code : "",
					error: result.ok ? null : result.error,
				},
			},
			"*"
		);
	})();
}

async function generate(
	settings: AiSettings,
	req: SemanticRequest
): Promise<{ ok: true; code: string; model: string } | { ok: false; error: string }> {
	const keys = allKeys(settings);
	if (keys.length === 0) {
		const msg = "no API key configured — add a Groq/OpenRouter key in Settings or .env";
		pushLog({ type: "error", text: `Semantic view for ${req.url} skipped — ${msg}.` });
		return { ok: false, error: msg };
	}

	const model =
		settings.model.trim() ||
		envDefaultModel() ||
		DEFAULT_MODELS[settings.provider];
	const prompt = buildSemanticPrompt(req);

	pushLog({
		type: "request",
		text: `Semantic view for ${req.url} (${model}) — ${req.sample.length} chars of dataset.`,
	});

	let swcReady = false;
	let lastError = "no key responded";
	for (let i = 0; i < keys.length; i++) {
		try {
			pushLog({
				type: "request",
				text: `POST ${settings.provider} chat/completions for semantic UI with key ${maskKey(keys[i])} (${i + 1}/${keys.length})`,
				keyHint: maskKey(keys[i]),
			});
			const reply = await callProvider(settings.provider, model, keys[i], prompt);
			const source = extractCode(reply);
			if (!source) throw new Error("model returned empty code");

			if (!swcReady) {
				await initSwc();
				swcReady = true;
			}
			const code = compileTsx(source);
			if (!code || !code.trim()) throw new Error("SWC compile produced empty output");

			pushLog({
				type: "ok",
				text: `Key ${maskKey(keys[i])} responded — compiled ${source.length} chars of TSX → ${code.length} chars of JS.`,
				keyHint: maskKey(keys[i]),
			});
			return { ok: true, code, model };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			pushLog({
				type: "error",
				text: `Key ${maskKey(keys[i])} failed — ${msg.slice(0, 300)}`,
				keyHint: maskKey(keys[i]),
			});
			if (err instanceof ProviderError && !shouldRotate(err.status)) {
				return { ok: false, error: msg };
			}
			lastError = msg;
			if (i === keys.length - 1) lastError = `all ${keys.length} key(s) exhausted — ${lastError}`;
		}
	}
	return { ok: false, error: lastError };
}

/** Compile generated TSX for the page's inline htm+Preact runtime globals. */
function compileTsx(source: string): string {
	try {
		const out = transformSync(source, {
			filename: "semantic-view.tsx",
			jsc: {
				parser: { syntax: "typescript", tsx: true },
				target: "es2022",
				transform: {
					react: {
						runtime: "classic",
						pragma: "h",
						pragmaFrag: "Fragment",
					},
				},
			},
			module: { type: "es6" },
		});
		return (out.code ?? "").trim();
	} catch (err) {
		throw new Error(`SWC compile failed: ${err instanceof Error ? err.message : err}`);
	}
}

function buildSemanticPrompt(req: SemanticRequest): string {
	const dataset = req.sample.slice(0, 16_000);
	return [
		"You generate an embedded, read-only data viewer for a JSON/GraphQL API response.",
		"The viewer runs inside a sandboxed web page. No imports, no network, no external deps.",
		"",
		"Runtime globals already available in the page (do NOT import them):",
		"  h        — preact hyperscript (global preact h, bound as `h`)",
		"  Fragment — preact fragment (already global)",
		"  render   — preact render (already global)",
		"  html     — htm template helper, `html` = htm.bind(h)",
		"  data     — the response payload (global `window.__SEMANTIC_DATASET__`)",
		"",
		"Mount contract — your code MUST set, at the end:",
		"  window.__SEMI_MOUNT__ = (root) => { render(<View data={data} />, root); };",
		"",
		"Rules:",
		" - Output a SINGLE fenced TypeScript/TSX block, nothing else.",
		" - No `import`, `export`, `require`, or external libraries.",
		" - Use h/render/html only (e.g. `html`<div> tags via htm templates) or JSX.",
		" - Read-only summary UI: a title, cards for top-level scalars, a table for",
		"   arrays of objects (key/value columns, click value to copy), collapsible",
		"   nested objects, an expand/collapse-all control. Dark theme inline styles.",
		" - For any URL-looking string value, render a link with href=value.",
		" - Handle null/undefined/empty gracefully. Assume the data is well-formed.",
		" - Use plain TS types; avoid exotic syntax so it compiles. Prefer optional",
		"   chaining `?.` and `??`. No fragments (`<></>`); always wrap in one root",
		"   element.",
		" - Do NOT include comments or explanations. Return ONLY the code fence.",
		"",
		"Request metadata (you may surface some of it):",
		`  url: ${req.url}`,
		`  kind: ${String(req.meta.kind ?? "json")}`,
		`  status: ${String(req.meta.status ?? "?")}`,
		"",
		"Dataset sample (may be truncated; guard against missing keys):",
		"```json",
		dataset,
		"```",
	].join("\n");
}

// ---------------------------------------------------------------------------
// App-side generated-view cache (localStorage).
// ---------------------------------------------------------------------------

function readAppCache(key: string): CachedView | null {
	try {
		const map = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "{}") as Record<
			string,
			CachedView
		>;
		const rec = map[key];
		if (rec && typeof rec.code === "string" && rec.code.length > 0) return rec;
		return null;
	} catch {
		return null;
	}
}

function writeAppCache(rec: CachedView): void {
	try {
		const map = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "{}") as Record<
			string,
			CachedView
		>;
		map[rec.key] = rec;
		const keys = Object.keys(map);
		if (keys.length > APP_CACHE_MAX) {
			keys
				.map((k) => map[k])
				.sort((a, b) => a.ts - b.ts)
				.slice(0, keys.length - APP_CACHE_MAX)
				.forEach((old) => delete map[old.key]);
		}
		localStorage.setItem(CACHE_KEY, JSON.stringify(map));
	} catch {}
}

/** Install the window "message" listener; returns a cleanup function. */
export function installSemanticMessageListener(): () => void {
	const handler = (ev: MessageEvent) => handleSemanticRequest(ev.data, ev.source);
	addEventListener("message", handler);
	return () => removeEventListener("message", handler);
}