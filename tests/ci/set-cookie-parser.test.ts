// Unit tests for the Set-Cookie header parser
// (shared/set-cookie-parser.ts). This is the boundary where cookie sync
// correctness starts: a cookie that parses wrong here is applied wrong to
// every proxied site. Covers edge cases and false positives.

import test from "node:test";
import assert from "node:assert/strict";
import parse, {
	parseNameValuePair,
	parseString,
	splitCookiesString,
} from "../../packages/core/src/shared/set-cookie-parser.ts";

test("parses a basic cookie with attributes", () => {
	const [cookie] = parse(
		"session=abc123; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600"
	);
	assert.equal(cookie.name, "session");
	assert.equal(cookie.value, "abc123");
	assert.equal(cookie.path, "/");
	assert.equal(cookie.httpOnly, true);
	assert.equal(cookie.sameSite, "Lax");
	assert.equal(cookie.maxAge, 3600);
});

test("handles values containing '='", () => {
	const [cookie] = parse("token=abc=def==; Path=/");
	assert.equal(cookie.name, "token");
	assert.equal(cookie.value, "abc=def==");
});

test("parses expires dates", () => {
	const [cookie] = parse(
		"id=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT"
	);
	assert.ok(cookie.expires instanceof Date);
	assert.equal(cookie.expires.toUTCString(), "Wed, 21 Oct 2015 07:28:00 GMT");
});

test("rejects empty input", () => {
	assert.deepEqual(parse(""), []);
	assert.deepEqual(parse("   "), []);
	assert.deepEqual(parse(undefined), []);
});

test("rejects control characters", () => {
	assert.equal(parseString("bad=va\u0000lue"), null);
	assert.equal(parseNameValuePair("bad\u0001=value"), null);
});

test("rejects oversized cookie pairs (>4096 bytes)", () => {
	const big = "x".repeat(4097);
	assert.equal(parseString(`big=${big}`), null);
});

test("rejects __Secure-/__Host- prefixed names without a name", () => {
	assert.equal(parseNameValuePair("=__Secure-abc"), null);
	assert.equal(parseNameValuePair("=__Host-abc"), null);
	assert.notEqual(parseNameValuePair("=value"), null);
});

test("splits multiple cookies joined with ', '", () => {
	const parts = splitCookiesString("a=1, b=2, c=3");
	assert.deepEqual(parts, ["a=1", "b=2", "c=3"]);
});

test("semicolon-joined attributes stay one cookie", () => {
	const parts = splitCookiesString("a=1; Path=/; HttpOnly");
	assert.deepEqual(parts, ["a=1; Path=/; HttpOnly"]);
});

test("does not split at commas inside expires dates", () => {
	const parts = splitCookiesString(
		"a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT"
	);
	assert.deepEqual(parts, ["a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT"]);
});

test("splits at a comma followed by a cookie pair, not inside expires", () => {
	const parts = splitCookiesString(
		"a=1; Path=/; HttpOnly, b=2; Expires=Wed, 21 Oct 2015 07:28:00 GMT"
	);
	assert.deepEqual(parts, [
		"a=1; Path=/; HttpOnly",
		"b=2; Expires=Wed, 21 Oct 2015 07:28:00 GMT",
	]);
});

test("handles non-string and array inputs to splitCookiesString", () => {
	assert.deepEqual(splitCookiesString(["a=1"]), ["a=1"]);
	assert.deepEqual(splitCookiesString(42), []);
	assert.deepEqual(splitCookiesString(null), []);
});

test("round-trips through split + parse", () => {
	const header =
		"a=1; Path=/; HttpOnly, b=2; Expires=Wed, 21 Oct 2015 07:28:00 GMT";
	const cookies = splitCookiesString(header).flatMap((part) => parse(part));
	assert.equal(cookies.length, 2);
	assert.equal(cookies[0].name, "a");
	assert.equal(cookies[0].httpOnly, true);
	assert.equal(cookies[1].name, "b");
	assert.equal(cookies[1].expires?.toUTCString(), "Wed, 21 Oct 2015 07:28:00 GMT");
});
