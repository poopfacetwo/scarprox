// Unit tests for the CSP emulation rewriter (shared/rewriters/csp.ts).
//
// The rewriter relaxes Content-Security-Policy headers instead of deleting
// them: proxied pages run inline scripts, blob workers, and eval'd code from
// the proxy origin, so a strict origin policy would break them. These tests
// pin down the edge cases: dropped directives, dedup, unknown directive
// preservation, and policies that shrink to nothing.
//
// The module is pure on purpose so it can run under plain node.

import test from "node:test";
import assert from "node:assert/strict";
import { rewriteCsp } from "../../packages/core/src/shared/rewriters/csp.ts";

const ORIGIN = "https://proxy.example";

test("script-src gains the proxy runtime sources", () => {
	const out = rewriteCsp("script-src 'self' https://cdn.example.com", ORIGIN);
	const directive = out.split("; ")[0];
	for (const source of [
		"'self'",
		"https://cdn.example.com",
		"'unsafe-inline'",
		"'unsafe-eval'",
		"blob:",
		"data:",
		ORIGIN,
	]) {
		assert.ok(directive.includes(source), `missing ${source} in ${directive}`);
	}
});

test("default-src gets the same relaxation as script-src", () => {
	const out = rewriteCsp("default-src 'none'", ORIGIN);
	const directive = out.split("; ")[0];
	assert.ok(directive.includes("'unsafe-inline'"));
	assert.ok(directive.includes("'unsafe-eval'"));
	assert.ok(directive.includes(ORIGIN));
	// 'none' is only effective when it's the sole source; the added sources
	// must coexist with it so the browser falls back to the allowed list
	assert.ok(directive.includes("'none'"));
});

test("style-src gains unsafe-inline and the proxy origin", () => {
	const out = rewriteCsp("style-src 'self'", ORIGIN);
	assert.ok(out.includes("style-src 'self' 'unsafe-inline' " + ORIGIN));
});

test("connect-src gains the proxy origin for SW traffic", () => {
	const out = rewriteCsp("connect-src 'self'", ORIGIN);
	assert.ok(out.includes("connect-src 'self' " + ORIGIN));
});

test("img-src/media-src/font-src gain blob: and data:", () => {
	const out = rewriteCsp("img-src 'self'; media-src 'self'; font-src 'self'", ORIGIN);
	for (const directive of out.split("; ")) {
		assert.ok(directive.includes("blob:"), `${directive} missing blob:`);
		assert.ok(directive.includes("data:"), `${directive} missing data:`);
	}
});

test("frame-ancestors is rewritten to the proxy origin, not dropped", () => {
	const out = rewriteCsp("frame-ancestors 'none'", ORIGIN);
	assert.equal(out, "frame-ancestors " + ORIGIN);
});

test("sandbox and trusted-types directives are dropped", () => {
	const out = rewriteCsp(
		"default-src 'self'; sandbox allow-scripts; require-trusted-types-for 'script'; trusted-types my-policy",
		ORIGIN
	);
	assert.ok(!out.includes("sandbox"));
	assert.ok(!out.includes("trusted-types"));
	assert.ok(!out.includes("require-trusted-types-for"));
});

test("a policy made only of dropped directives shrinks to empty", () => {
	assert.equal(rewriteCsp("sandbox", ORIGIN), "");
	assert.equal(rewriteCsp(" ; ; ", ORIGIN), "");
});

test("unknown directives are preserved verbatim", () => {
	const out = rewriteCsp("base-uri 'self'; form-action https://x.com", ORIGIN);
	assert.ok(out.includes("base-uri 'self'"));
	assert.ok(out.includes("form-action https://x.com"));
});

test("sources are deduplicated", () => {
	const out = rewriteCsp("img-src 'self' data:", ORIGIN);
	const sources = out
		.split("; ")[0]
		.split(" ")
		.slice(1);
	const seen = new Set(sources);
	assert.equal(seen.size, sources.length, "duplicate sources found");
});

test("nonce-based policies keep the nonce but add the runtime sources", () => {
	const out = rewriteCsp("script-src 'nonce-abc123' 'strict-dynamic'", ORIGIN);
	assert.ok(out.includes("'nonce-abc123'"));
	assert.ok(out.includes("'unsafe-inline'"));
	// NOTE: per spec, 'unsafe-inline' is ignored when a nonce is present, so a
	// nonce-locked site may still block injection — an accepted limitation
});

test("directive names are case-insensitive", () => {
	const out = rewriteCsp("Script-Src 'self'", ORIGIN);
	assert.ok(out.toLowerCase().includes("script-src"));
});

test("whitespace and trailing semicolons are tolerated", () => {
	const out = rewriteCsp("  default-src 'self' ;  img-src 'self';", ORIGIN);
	assert.equal(out.split("; ").length, 2);
	assert.ok(out.includes("img-src 'self' blob: data:"));
});
