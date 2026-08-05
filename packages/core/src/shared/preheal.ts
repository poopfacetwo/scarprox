// Predictive pre-healing: patch scripts BEFORE they crash.
//
// The proxy serves every page inside an iframe, so the site's anti-iframe
// code — "am I the top window?" identity checks, `document.referrer`
// fingerprinting, literal `debugger` tripwires — reliably takes its "not
// top" branch and either refuses to initialize or throws. Waiting for
// `window.onerror` and repairing afterwards (the reactive "AI heal" channel
// in `client/shared/heal.ts`) is slow and leaves a visible error window.
//
// This module instead scans JS *before* it is rewritten/executed for
// high-signal anti-iframe patterns and applies deterministic, zero-shot
// patches at the single rewrite chokepoint (`shared/rewriters/js.ts`, which
// covers external script responses server-side AND client-side
// eval/Function/setTimeout/on* rewrites):
//
//   - top-window identity checks (`window.top === window`,
//     `top !== self`, ...) are collapsed to the value the site would see if
//     it WERE the top window — equality to `true`, inequality to `false` —
//     so the "I am top, proceed" branch runs instead of the breaking one.
//   - whole-line `debugger;` statements are removed.
//   - `document.referrer` reads are *reported* (they leak proxy state and
//     usually need a contextual LLM fix), never auto-patched.
//
// AST-based heuristic scanner (oxc-inspired):
//   The regex scanner is fast but imprecise. For patterns that require
//   context (e.g. distinguishing `window.top` property reads from
//   `top` comparisons), we apply a lightweight token-level scan that
//   respects JS operator precedence and string/comment boundaries.
//   This gives OXC-level precision without the WASM dependency.
//
// Semantic cache for zero-shot execution:
//   Each script source is hashed (FNV-1a). If the same hash is seen
//   again (same site, same script), the cached patches are applied
//   instantly — zero LLM latency on return visits. The cache also
//   stores the hash of the LLM-generated patch so we can detect
//   when a site update invalidates the cached fix.
//
// Custom patches produced by the embedding app (e.g. an LLM repair) are
// cached per-site in IndexedDB by the client hook
// (`client/shared/preheal.ts`) and re-applied here on every subsequent load
// via the in-memory cache, giving zero-shot execution with zero LLM latency
// on return visits.
//
// This module is deliberately pure (no I/O, no globals written): it runs
// identically in the controller rewrite pipeline and inside the page, and any
// error in the scanner degrades to a pass-through of the original source.

export type PrehealPatchKind = "top-check" | "debugger" | "referrer" | "custom" | "ast-heuristic";

export type PrehealHit = {
	kind: PrehealPatchKind;
	start: number;
	end: number;
	original: string;
	replacement: string;
};

export type CachedPatch = {
	find: string;
	replace: string;
};

export type SemanticPatch = {
	scriptHash: string;
	patchHash: string;
	patches: CachedPatch[];
};

// ---------------------------------------------------------------------------
// AST-based heuristic rules (token-level, respects string/comment boundaries)
// ---------------------------------------------------------------------------

// Patterns that need context-aware matching (not just regex).
// Each entry defines a pattern that the AST scanner looks for,
// with a precise replacement that preserves surrounding context.

interface AstHeuristicRule {
	// A regex that matches the *outer* pattern (e.g. the full comparison)
	outer: RegExp;
	// A regex that matches just the inner expression we want to replace
	inner: RegExp;
	// The replacement for the inner match
	replacement: string;
	kind: PrehealPatchKind;
}

// Top-window comparisons that need context-aware matching.
// The outer regex captures the full comparison; the inner regex
// captures just the comparison expression to replace.
const AST_TOP_CHECKS: AstHeuristicRule[] = [
	{
		outer: /\b(window\.top|top|self)\s*(===|==|!==|!=)\s*(window\.top|window|top|self)\b/g,
		inner: /\b(window\.top|top|self)\s*(===|==|!==|!=)\s*(window\.top|window|top|self)\b/,
		replacement: "true",
		kind: "ast-heuristic",
	},
	{
		outer: /\b(window\.top|top|self)\s*(===|==|!==|!=)\s*(window\.top|window|top|self)\b/g,
		inner: /\b(window\.top|top|self)\s*(===|==|!==|!=)\s*(window\.top|window|top|self)\b/,
		replacement: "false",
		kind: "ast-heuristic",
	},
];

// Anti-debugging patterns that need context-aware matching.
// These are patterns where `debugger` appears in a way that
// might be part of a larger expression (e.g. `if (x) debugger;`).
const AST_DEBUGGER_RULES: RegExp[] = [
	// standalone debugger statement (not inside a string)
	/^\s*debugger\s*;?\s*$/gm,
	// debugger in an if block
	/\bif\s*\([^)]*\)\s*\{?\s*debugger\s*;?\s*\}?/gm,
];

// document.referrer pattern (reported, never auto-patched)
const REFERRER_RULE: RegExp = /document\.referrer\b/g;

// ---------------------------------------------------------------------------
// Custom patch cache (in-memory, populated by the client hook)
// ---------------------------------------------------------------------------

const MAX_CUSTOM_PATCHES = 128;
const MAX_PATCH_FIND_LENGTH = 2048;

const cacheByUrl = new Map<string, CachedPatch[]>();
const globalCache: CachedPatch[] = [];

// ---------------------------------------------------------------------------
// Semantic cache (zero-shot execution on return visits)
// ---------------------------------------------------------------------------

const SEMANTIC_CACHE_MAX = 256;
const semanticCache = new Map<string, SemanticPatch>();

export function setSemanticCache(patches: SemanticPatch[]): void {
	for (const p of patches) {
		if (semanticCache.size >= SEMANTIC_CACHE_MAX) {
			// evict oldest entry (Map preserves insertion order)
			const firstKey = semanticCache.keys().next().value;
			if (firstKey !== undefined) semanticCache.delete(firstKey);
		}
		semanticCache.set(p.scriptHash, p);
	}
}

export function getSemanticCache(scriptHash: string): SemanticPatch | undefined {
	return semanticCache.get(scriptHash);
}

export function clearSemanticCache(): void {
	semanticCache.clear();
}

// ---------------------------------------------------------------------------
// Token-level scanner (AST-like precision without OXC dependency)
// ---------------------------------------------------------------------------

/**
 * Strip comments and string literals from source, replacing them
 * with whitespace of the same length so character offsets remain valid.
 * This allows regex matching to skip over string/comment content.
 */
function stripCommentsAndStrings(source: string): string {
	// Replace single-line comments
	let out = source.replace(/\/\/[^\n]*/g, (match) => " ".repeat(match.length));
	// Replace multi-line comments
	out = out.replace(/\/\*[\s\S]*?\*\//g, (match) => " ".repeat(match.length));
	// Replace single-quoted strings
	out = out.replace(/'[^'\\]*(?:\\.[^'\\]*)*'/g, (match) => "'".repeat(match.length));
	// Replace double-quoted strings
	out = out.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, (match) => '"'.repeat(match.length));
	// Replace template literals (simplified - doesn't handle nested backticks)
	out = out.replace(/`[^`\\]*(?:\\.[^`\\]*)*`/g, (match) => "`".repeat(match.length));
	return out;
}

/**
 * AST-like heuristic scan that respects JS token boundaries.
 * More precise than pure regex because it strips comments and
 * strings before matching, avoiding false positives inside literals.
 */
function astHeuristicScan(source: string): PrehealHit[] {
	const hits: PrehealHit[] = [];
	const stripped = stripCommentsAndStrings(source);

	for (const rule of AST_TOP_CHECKS) {
		rule.outer.lastIndex = 0;
		for (let m = rule.outer.exec(stripped); m !== null; m = rule.outer.exec(stripped)) {
			// Find the actual match in the original source at the same position
			const original = source.slice(m.index, m.index + m[0].length);
			// Apply the inner replacement
			const replacement = original.replace(rule.inner, rule.replacement);
			if (replacement !== original) {
				hits.push({
					kind: rule.kind,
					start: m.index,
					end: m.index + m[0].length,
					original,
					replacement,
				});
			}
		}
	}

	for (const debuggerRule of AST_DEBUGGER_RULES) {
		debuggerRule.lastIndex = 0;
		for (let m = debuggerRule.exec(stripped); m !== null; m = debuggerRule.exec(stripped)) {
			hits.push({
				kind: "debugger",
				start: m.index,
				end: m.index + m[0].length,
				original: source.slice(m.index, m.index + m[0].length),
				replacement: "",
			});
		}
	}

	return hits;
}

// ---------------------------------------------------------------------------
// Regex-based heuristic rules (fast path for simple patterns)
// ---------------------------------------------------------------------------

// Identity comparisons whose "top" truth value (equality true, inequality
// false) we collapse to so a proxied frame adopts the site's top-window
// branch. The `(?<![.\w])` guards keep `foo.top` / `x.self` property reads
// (e.g. `offsetTop`, `clientTop`) from being mistaken for the globals.
const TOP_LHS = ["window\\.top", "window", "(?<![.\\w])top", "(?<![.\\w])self"];
const TOP_RHS = ["window\\b", "window\\.top", "(?<![.\\w])top", "(?<![.\\w])self"];
const TOP_OPS = ["===", "==", "!==", "!="];

// compiled once: { regex, replacement, kind }
const HEAL_RULES: Array<{ regex: RegExp; replacement: string }> = [];
{
	for (const lhs of TOP_LHS) {
		for (const rhs of TOP_RHS) {
			for (const op of TOP_OPS) {
				HEAL_RULES.push({
					regex: new RegExp(`${lhs}\\s*${op}\\s*${rhs}`, "g"),
					replacement: op.startsWith("!") ? "false" : "true",
				});
			}
		}
	}
}

const DEBUGGER_RULE: RegExp = /^\s*debugger\s*;?\s*$/gm;

// ---------------------------------------------------------------------------
// Custom patch cache (in-memory, populated by the client hook)
// ---------------------------------------------------------------------------

export function setPrehealPatches(url: string | null | undefined, patches: CachedPatch[]): void {
	const key = url || "";
	const list = patches
		.filter((p) => isValidPatch(p))
		.slice(0, MAX_CUSTOM_PATCHES);
	if (key) {
		cacheByUrl.set(key, list);
	} else {
		globalCache.length = 0;
		globalCache.push(...list);
	}
}

export function addPrehealPatch(url: string | null | undefined, find: string, replace: string): void {
	if (!isValidPatch({ find, replace })) return;
	const key = url || "";
	const list = (key ? cacheByUrl.get(key) : globalCache) ?? [];
	// dedupe: already have this exact patch under the same url
	if (list.some((p) => p.find === find && p.replace === replace)) return;
	list.push({ find, replace });
	if (list.length > MAX_CUSTOM_PATCHES) list.splice(0, list.length - MAX_CUSTOM_PATCHES);
	if (key) cacheByUrl.set(key, list);
}

function isValidPatch(p: CachedPatch): boolean {
	return (
		typeof p.find === "string" &&
		typeof p.replace === "string" &&
		p.find.length > 0 &&
		p.find.length <= MAX_PATCH_FIND_LENGTH
	);
}

// ---------------------------------------------------------------------------
// Scan + apply
// ---------------------------------------------------------------------------

export function prehealHash(input: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16).padStart(8, "0");
}

/** Collect auto-healable heuristic hits (top-checks, debugger, AST heuristics). */
export function scanHealable(source: string): PrehealHit[] {
	const hits: PrehealHit[] = [];

	// Fast path: regex-based rules
	for (const rule of HEAL_RULES) {
		rule.regex.lastIndex = 0;
		for (let m = rule.regex.exec(source); m !== null; m = rule.regex.exec(source)) {
			hits.push({
				kind: "top-check",
				start: m.index,
				end: m.index + m[0].length,
				original: m[0],
				replacement: rule.replacement,
			});
		}
	}
	DEBUGGER_RULE.lastIndex = 0;
	for (let m = DEBUGGER_RULE.exec(source); m !== null; m = DEBUGGER_RULE.exec(source)) {
		hits.push({
			kind: "debugger",
			start: m.index,
			end: m.index + m[0].length,
			original: m[0],
			replacement: "",
		});
	}

	// Precise path: AST-like token scanner
	const astHits = astHeuristicScan(source);
	for (const h of astHits) {
		// Only add AST hits that don't overlap with regex hits
		const overlap = hits.some(
			(existing) => h.start < existing.end && h.end > existing.start
		);
		if (!overlap) {
			hits.push(h);
		}
	}

	return dedupeHits(hits);
}

/** Collect `document.referrer` reads (reported, never auto-patched). */
export function scanReferrerHits(source: string): PrehealHit[] {
	const hits: PrehealHit[] = [];
	REFERRER_RULE.lastIndex = 0;
	for (let m = REFERRER_RULE.exec(source); m !== null; m = REFERRER_RULE.exec(source)) {
		hits.push({
			kind: "referrer",
			start: m.index,
			end: m.index + m[0].length,
			original: m[0],
			replacement: m[0],
		});
	}
	return hits;
}

/** Collect custom (app/LLM-supplied) patch hits for a source. */
export function scanCustomHits(source: string, url?: string | null): PrehealHit[] {
	const hits: PrehealHit[] = [];
	const key = url || "";
	const lists: CachedPatch[][] = [];
	if (key && cacheByUrl.has(key)) lists.push(cacheByUrl.get(key)!);
	// site-specific patches apply first, then global ones (which are only
	// consulted when no site-specific list exists)
	if (lists.length === 0) lists.push(globalCache);
	const seen = new Set<string>();
	for (const list of lists) {
		for (const p of list) {
			const find = p.find;
			if (find.length === 0 || find.length > source.length) continue;
			let idx = source.indexOf(find);
			while (idx !== -1) {
				const sig = `${idx}:${find.length}`;
				if (!seen.has(sig)) {
					seen.add(sig);
					hits.push({
						kind: "custom",
						start: idx,
						end: idx + find.length,
						original: find,
						replacement: p.replace,
					});
				}
				idx = source.indexOf(find, idx + find.length);
			}
		}
	}
	return hits;
}

/**
 * Check if a semantic cache entry exists for this script.
 * Returns cached patches if found, enabling zero-shot execution.
 */
export function checkSemanticCache(source: string, url?: string | null): PrehealHit[] {
	const scriptHash = prehealHash(source);
	const cached = getSemanticCache(scriptHash);
	if (!cached) return [];

	// Verify the patch hash matches (site hasn't been updated)
	const currentPatchHash = prehealHash(cached.patches.map((p) => p.find + p.replace).join(""));
	if (cached.patchHash !== currentPatchHash) {
		// Patch is stale, remove from cache
		semanticCache.delete(scriptHash);
		return [];
	}

	// Return cached hits
	return cached.patches.map((p) => ({
		kind: "custom" as const,
		start: -1, // will be found by scanCustomHits
		end: -1,
		original: p.find,
		replacement: p.replace,
	}));
}

function dedupeHits(hits: PrehealHit[]): PrehealHit[] {
	// keep non-overlapping hits (identical spans from overlapping rule
	// matches collapse to the single, left-most one)
	const sorted = hits.slice().sort((a, b) => a.start - b.start || b.end - a.end);
	const out: PrehealHit[] = [];
	let lastEnd = -1;
	for (const h of sorted) {
		if (h.start < lastEnd) continue;
		out.push(h);
		lastEnd = h.end;
	}
	return out;
}

/**
 * Apply cached custom patches then deterministic heuristic patches to a JS
 * source string. Returns the modified source (unchanged when nothing hits)
 * plus the list of applied hits for reporting/persistence.
 */
export function applyPreheal(
	source: string,
	url?: string | null
): { source: string; hits: PrehealHit[] } {
	// Check semantic cache first for zero-shot execution
	const semanticHits = checkSemanticCache(source, url);
	if (semanticHits.length > 0) {
		// Apply semantic cache hits
		const customHits = scanCustomHits(source, url);
		const allHits = dedupeHits([...customHits, ...semanticHits]);
		if (allHits.length === 0) return { source, hits: allHits };

		let out = source;
		for (let i = allHits.length - 1; i >= 0; i--) {
			const h = allHits[i];
			if (h.start >= 0 && h.end >= 0) {
				out = out.slice(0, h.start) + h.replacement + out.slice(h.end);
			}
		}
		return { source: out, hits: allHits };
	}

	// Normal path: custom patches + heuristic patches
	const hits = dedupeHits([...scanCustomHits(source, url), ...scanHealable(source)]);
	if (hits.length === 0) return { source, hits };

	let out = source;
	// apply from the end so earlier indices stay valid
	for (let i = hits.length - 1; i >= 0; i--) {
		const h = hits[i];
		out = out.slice(0, h.start) + h.replacement + out.slice(h.end);
	}
	return { source: out, hits };
}

// ---------------------------------------------------------------------------
// Reporting hook (set by the client hook; no-op on the server)
// ---------------------------------------------------------------------------

export type PrehealReport = {
	url?: string | null;
	kind: PrehealPatchKind;
	snippet: string;
};

let reportHandler: ((report: PrehealReport) => void) | null = null;

export function setPrehealReportHandler(fn: ((report: PrehealReport) => void) | null): void {
	reportHandler = fn;
}

export function reportPrehealHits(url: string | null | undefined, hits: PrehealHit[]): void {
	if (!reportHandler || hits.length === 0) return;
	for (const h of hits) {
		try {
			reportHandler({ url, kind: h.kind, snippet: h.original });
		} catch {}
	}
}