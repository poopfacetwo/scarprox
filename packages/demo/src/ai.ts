// ai.ts — optional "AI heal" integration for the demo.
//
// Everything here is opt-in. The master switch lives in `aiSettingsStore` and
// defaults to OFF; until a user flips it on, no page error is ever sent
// anywhere. Keys are used directly in the browser (both providers expose
// CORS-friendly OpenAI-compatible endpoints), never stored server-side.
//
// Providers:
//   - groq:      api.groq.com (keys from VITE_GROQ_API_KEY / _2 .. _5 or Settings)
//   - openrouter: openrouter.ai (VITE_OPENROUTER_API_KEY or Settings)

import type { AiSettings } from "./store";

export type HealRequest = {
	id: string;
	url: string;
	message: string;
	source: string | null;
	lineno: number | null;
	colno: number | null;
	stack: string;
	script: string | null;
};

export type HealResult =
	| { ok: true; code: string }
	| { ok: false; error: string };

const REQUEST = "$scramjet$heal$request";
const RESPONSE = "$scramjet$heal$response";

export function envGroqKeys(): string[] {
	return [0, 1, 2, 3, 4]
		.map((i) => {
			const key =
				i === 0
					? import.meta.env.VITE_GROQ_API_KEY
					: import.meta.env[`VITE_GROQ_API_KEY_${i + 1}`];
			return typeof key === "string" && key.trim() ? key.trim() : null;
		})
		.filter((k): k is string => !!k);
}

export function envOpenRouterKey(): string {
	const key = import.meta.env.VITE_OPENROUTER_API_KEY;
	return typeof key === "string" ? key.trim() : "";
}

export function envDefaultProvider(): AiSettings["provider"] {
	return import.meta.env.VITE_LLM_PROVIDER === "openrouter"
		? "openrouter"
		: "groq";
}

export function envDefaultModel(): string {
	const m = import.meta.env.VITE_LLM_MODEL;
	return typeof m === "string" ? m.trim() : "";
}

export const DEFAULT_MODELS: Record<AiSettings["provider"], string> = {
	groq: "llama-3.3-70b-versatile",
	openrouter: "meta-llama/llama-3.3-70b-instruct",
};

/**
 * Every key the demo can use, in priority order:
 *   1. the key typed into Settings,
 *   2. the "extra keys" comma list from Settings,
 *   3. all five VITE_GROQ_API_KEY[_2.._5] slots from .env.
 * Duplicates are removed so a key pasted in two places is only tried once.
 */
export function allKeys(settings: AiSettings): string[] {
	const seen = new Set<string>();
	const keys: string[] = [];
	const push = (k: string) => {
		const t = k.trim();
		if (t && !seen.has(t)) {
			seen.add(t);
			keys.push(t);
		}
	};
	if (settings.provider === "openrouter") {
		push(settings.apiKey);
		push(envOpenRouterKey());
	} else {
		push(settings.apiKey);
		for (const k of settings.extraKeys) push(k);
		for (const k of envGroqKeys()) push(k);
	}
	return keys;
}

/** True when the provider told us this key is bad / exhausted — rotate away. */
export function shouldRotate(status: number): boolean {
	return status === 401 || status === 403 || status === 429 || status >= 500;
}

/** Typed provider error so the rotation loop can tell status codes apart. */
export class ProviderError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function buildPrompt(payload: HealRequest, settings: AiSettings): string {
	const lines = [
		"You are a JavaScript expert debugging a web proxy. A script running inside",
		"a sandboxed iframe threw an error and the page broke.",
		"",
		`Page URL: ${payload.url}`,
		`Error: ${payload.message}`,
		`At: ${payload.source ?? "unknown"}:${payload.lineno ?? "?"}:${payload.colno ?? "?"}`,
	];
	if (payload.stack) {
		lines.push("", "Stack trace:", payload.stack.slice(0, 4000));
	}
	if (settings.sendSiteCode && payload.script) {
		lines.push(
			"",
			"Relevant script source (may be partially rewritten by the proxy):",
			"<script>",
			payload.script.slice(0, 40_000),
			"</script>"
		);
	}
	lines.push(
		"",
		"Rewrite the broken part of the script so it runs safely in a sandboxed",
		"iframe (no window.top checks, no raw WebRTC leaks, no out-of-page",
		"navigation). Return ONLY valid JavaScript code with no markdown",
		"fences and no explanations. If you cannot produce a fix, return exactly:",
		"// SCRAMJET_NO_FIX"
	);
	return lines.join("\n");
}

/** Strip ```js fences and surrounding whitespace from a model reply. */
export function extractCode(reply: string): string {
	let code = reply.trim();
	const fence = /^```(?:javascript|js)?\s*([\s\S]*?)\s*```\s*$/.exec(code);
	if (fence) code = fence[1].trim();
	if (!code || code === "// SCRAMJET_NO_FIX") return "";
	return code;
}

export async function callProvider(
	provider: AiSettings["provider"],
	model: string,
	apiKey: string,
	prompt: string
): Promise<string> {
	const isGroq = provider === "groq";
	const endpoint = isGroq
		? "https://api.groq.com/openai/v1/chat/completions"
		: "https://openrouter.ai/api/v1/chat/completions";

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 30_000);
	try {
		const res = await fetch(endpoint, {
			method: "POST",
			signal: controller.signal,
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
				...(isGroq
					? {}
					: { "HTTP-Referer": location.origin, "X-Title": "Flopy" }),
			},
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content: prompt }],
				temperature: 0.2,
				max_tokens: 4000,
			}),
		});
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			throw new ProviderError(
				res.status,
				`provider ${res.status}: ${body.slice(0, 300)}`
			);
		}
		const data = await res.json();
		const content = data?.choices?.[0]?.message?.content;
		if (typeof content !== "string") throw new Error("empty model response");
		return content;
	} finally {
		clearTimeout(timer);
	}
}

async function heal(payload: HealRequest, settings: AiSettings): Promise<HealResult> {
	const keys = allKeys(settings);
	if (keys.length === 0) {
		pushLog({
			type: "error",
			text: `Heal request for ${payload.url} skipped — no API key configured (add one in Settings or .env).`,
		});
		return {
			ok: false,
			error: "no key — add a Groq/OpenRouter key in Settings or .env",
		};
	}
	const model =
		settings.model.trim() ||
		envDefaultModel() ||
		DEFAULT_MODELS[settings.provider];

	pushLog({
		type: "request",
		text: `Heal request: ${payload.url} — ${payload.message.slice(0, 120)} (${model})`,
	});

	// Rotate through every configured key: a 401/403 means the key itself is
	// bad, a 429 means it is rate-limited, a 5xx means the provider is having
	// a moment — all are good reasons to try the next key before giving up.
	let lastError = "no key responded";
	for (let i = 0; i < keys.length; i++) {
		try {
			pushLog({
				type: "request",
				text: `POST ${settings.provider} chat/completions with key ${maskKey(keys[i])} (${i + 1}/${keys.length})`,
				keyHint: maskKey(keys[i]),
			});
			const reply = await callProvider(
				settings.provider,
				model,
				keys[i],
				buildPrompt(payload, settings)
			);
			pushLog({
				type: "ok",
				text: `Key ${maskKey(keys[i])} responded OK — ${extractCode(reply).length} chars of code returned.`,
				keyHint: maskKey(keys[i]),
			});
			return { ok: true, code: extractCode(reply) };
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
			if (i === keys.length - 1) {
				lastError = `all ${keys.length} key(s) exhausted — ${lastError}`;
			}
		}
	}
	return { ok: false, error: lastError };
}

// ---------------------------------------------------------------------------
// AI console — a live log of every request/response the AI features make.
// Subscribed to by the Settings page ("AI console" panel) so users can see
// exactly what their Groq/OpenRouter keys are doing and whether they work.
// ---------------------------------------------------------------------------

export type AILogEntry = {
	id: string;
	time: number;
	/** ok | error | request | response | info */
	type: "ok" | "error" | "request" | "response" | "info";
	text: string;
	/** masked key hint, e.g. `…abcd` — never the full key */
	keyHint?: string;
};

const MAX_LOG_ENTRIES = 200;
let aiLog: AILogEntry[] = [];
const logSubscribers = new Set<(log: AILogEntry[]) => void>();

/** Subscribe to the AI console log; returns an unsubscribe function. */
export function subscribeAILog(fn: (log: AILogEntry[]) => void): () => void {
	logSubscribers.add(fn);
	fn(aiLog);
	return () => logSubscribers.delete(fn);
}

export function pushLog(entry: Omit<AILogEntry, "id" | "time">) {
	aiLog = [...aiLog, { ...entry, id: Math.random().toString(36).slice(2), time: Date.now() }];
	if (aiLog.length > MAX_LOG_ENTRIES) {
		aiLog = aiLog.slice(aiLog.length - MAX_LOG_ENTRIES);
	}
	for (const fn of logSubscribers) fn(aiLog);
}

/** `sk-…1234` — enough to tell keys apart in logs, never the full secret. */
export function maskKey(key: string): string {
	const t = key.trim();
	if (t.length <= 8) return "…";
	return `${t.slice(0, 3)}…${t.slice(-4)}`;
}

/**
 * Validate a single API key with the cheapest possible call (GET /models).
 * Returns the HTTP status and a short human-readable verdict.
 */
export async function testKey(
	provider: AiSettings["provider"],
	key: string
): Promise<{ ok: boolean; status: number; detail: string }> {
	const isGroq = provider === "groq";
	const endpoint = isGroq
		? "https://api.groq.com/openai/v1/models"
		: "https://openrouter.ai/api/v1/models";
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 15_000);
	try {
		const res = await fetch(endpoint, {
			method: "GET",
			signal: controller.signal,
			headers: {
				Authorization: `Bearer ${key.trim()}`,
				...(isGroq ? {} : { "HTTP-Referer": location.origin, "X-Title": "Flopy" }),
			},
		});
		if (res.ok) {
			const data = await res.json().catch(() => null);
			const count = Array.isArray(data?.data) ? data.data.length : null;
			return {
				ok: true,
				status: res.status,
				detail:
					count !== null
						? `working — ${count} models available`
						: "working — request accepted",
			};
		}
		const body = await res.text().catch(() => "");
		return {
			ok: false,
			status: res.status,
			detail: `${res.status}: ${body.slice(0, 200) || "request rejected"}`,
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			detail: err instanceof Error ? err.message : String(err),
		};
	} finally {
		clearTimeout(timer);
	}
}

/** Test every configured key for the active provider and log the results. */
export async function testAllConfiguredKeys(settings: AiSettings): Promise<void> {
	const keys = allKeys(settings);
	pushLog({
		type: "info",
		text: `Testing ${keys.length} ${settings.provider} key(s) against the provider API…`,
	});
	if (keys.length === 0) {
		pushLog({
			type: "error",
			text: "No keys configured — add one below or in .env (VITE_GROQ_API_KEY).",
		});
		return;
	}
	for (const key of keys) {
		const result = await testKey(settings.provider, key);
		pushLog({
			type: result.ok ? "ok" : "error",
			text: result.ok
				? `Key ${maskKey(key)} is ${result.detail}`
				: `Key ${maskKey(key)} FAILED — ${result.detail}`,
			keyHint: maskKey(key),
		});
	}
}

// ---------------------------------------------------------------------------
// Runtime hooks — wired up once from the demo entrypoint.
// ---------------------------------------------------------------------------

let settingsProvider: () => AiSettings | null = () => null;
let onHealResult: ((info: { url: string; ok: boolean }) => void) | null = null;

export function setupAI(opts: {
	getSettings: () => AiSettings | null;
	onHealResult?: (info: { url: string; ok: boolean }) => void;
}) {
	settingsProvider = opts.getSettings;
	onHealResult = opts.onHealResult ?? null;
}

export function handleAIRequest(
	data: unknown,
	source: MessageEventSource | null
): void {
	if (!data || typeof data !== "object") return;
	const payload = (data as Record<string, unknown>)[REQUEST];
	if (!payload || typeof payload !== "object") return;
	if (!source || !("postMessage" in source)) return;

	// `source` is a Window (the proxied frame); the second arg is targetOrigin
	// for Window postMessage but an options object typed strictly, so cast.
	const sink = source as unknown as Window;
	const settings = settingsProvider();
	if (!settings || !settings.enabled || !settings.healErrors) {
		pushLog({
			type: "info",
			text: `Ignored heal request from ${(payload as HealRequest).url} — AI features are off.`,
		});
		sink.postMessage(
			{ [RESPONSE]: { id: (payload as HealRequest).id, code: "", error: "disabled" } },
			"*"
		);
		return;
	}

	void (async () => {
		const result = await heal(payload as HealRequest, settings);
		pushLog({
			type: result.ok ? "response" : "error",
			text: result.ok
				? `Healed ${(payload as HealRequest).url} — ${result.code.length} chars of JS re-injected.`
				: `Heal failed for ${(payload as HealRequest).url}: ${result.error}`,
		});
		sink.postMessage(
			{
				[RESPONSE]: {
					id: (payload as HealRequest).id,
					code: result.ok ? result.code : "",
					error: result.ok ? null : result.error,
				},
			},
			"*"
		);
		onHealResult?.({ url: (payload as HealRequest).url, ok: result.ok });
	})();
}

/** Install the window "message" listener; returns a cleanup function. */
export function installAIMessageListener(): () => void {
	const handler = (ev: MessageEvent) => handleAIRequest(ev.data, ev.source);
	addEventListener("message", handler);
	return () => removeEventListener("message", handler);
}
