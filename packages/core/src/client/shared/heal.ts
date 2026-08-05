import { ScramjetClient } from "@client/index";

// LLM error-reporting hook ("AI heal", opt-in).
//
// Every JS error that reaches the window of a proxied frame is reported to
// the embedding app via `parent.postMessage` so the app can decide whether to
// ask an LLM (Groq / OpenRouter) for a patched version of the failing script.
// The app replies with `$scramjet$heal$response` and, if it got a patch, we
// re-execute it in the page.
//
// This module only *reports*; whether anything is done with the report is up
// to the app's settings (master switch off by default). No site code ever
// leaves the page when the feature is disabled, because the app simply
// ignores the reports.

const REQUEST = "$scramjet$heal$request";
const RESPONSE = "$scramjet$heal$response";

export const enabled = (_client: ScramjetClient) =>
	"window" in globalThis && !!globalThis.parent;

function makeId() {
	return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function inlineScripts(): string[] {
	const scripts: string[] = [];
	try {
		const list = document.querySelectorAll("script:not([src])");
		for (const el of list) {
			const text = (el as HTMLScriptElement).textContent;
			if (text && text.trim().length > 0) scripts.push(text);
		}
	} catch {}
	return scripts;
}

async function fetchScriptSource(url: string): Promise<string | null> {
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 4000);
		const res = await fetch(url, { signal: controller.signal });
		clearTimeout(timer);
		if (!res.ok) return null;
		return (await res.text()).slice(0, 60_000);
	} catch {
		return null;
	}
}

export default function (client: ScramjetClient, self: typeof globalThis) {
	// Only the top window of a proxied frame tree reports (it catches errors
	// from all nested frames through capture); child frames rely on it.
	if (self.parent !== self) return;

	let pageUrl = "";
	try {
		pageUrl = client.url.href;
	} catch {}

	const report = async (info: {
		message: string;
		source?: string;
		lineno?: number;
		colno?: number;
		stack?: string;
	}) => {
		let script: string | null = null;
		const src = info.source ?? "";
		try {
			if (src && src !== pageUrl) {
				// external script: it lives in the proxy URL space, so it is
				// same-origin to this page and can be fetched for context
				script = await fetchScriptSource(src);
			} else {
				// inline script: heuristically attach the inline scripts
				const inline = inlineScripts();
				if (inline.length > 0) script = inline.join("\n\n").slice(0, 60_000);
			}
		} catch {}

		self.parent.postMessage(
			{
				[REQUEST]: {
					id: makeId(),
					url: pageUrl,
					message: info.message,
					source: src,
					lineno: info.lineno ?? null,
					colno: info.colno ?? null,
					stack: info.stack ?? "",
					script,
				},
			},
			"*"
		);
	};

	self.addEventListener(
		"error",
		(ev: ErrorEvent) => {
			// ignore errors from our own injection code
			if (ev.filename && ev.filename.includes("/controller/")) return;
			void report({
				message: ev.message,
				source: ev.filename,
				lineno: ev.lineno,
				colno: ev.colno,
				stack: ev.error instanceof Error ? ev.error.stack : undefined,
			});
		},
		true
	);

	self.addEventListener(
		"unhandledrejection",
		(ev: PromiseRejectionEvent) => {
			const reason = ev.reason;
			void report({
				message:
					reason instanceof Error
						? reason.message
						: `Unhandled promise rejection: ${String(reason)}`,
				stack: reason instanceof Error ? reason.stack : undefined,
			});
		},
		true
	);

	// Re-inject a healed script returned by the app.
	self.addEventListener("message", (ev: MessageEvent) => {
		const payload = ev.data?.[RESPONSE];
		if (!payload || typeof payload !== "object") return;
		if (typeof payload.code !== "string" || payload.code.length === 0) return;
		if (payload.code.length > 256_000) return;
		try {
			const script = document.createElement("script");
			script.textContent = payload.code;
			document.documentElement.appendChild(script);
			script.remove();
		} catch (err) {
			console.warn("[heal] failed to inject healed script", err);
		}
	});
}
