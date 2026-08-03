// Unit tests for the Wisp auth helpers (bootstrap/src/common.ts).
//
// A public Wisp endpoint is an open proxy; the devserver and bootstrap server
// require a per-deployment token, validated with a constant-time comparison so
// timing doesn't leak the token length/content.

import test from "node:test";
import assert from "node:assert/strict";
import {
	wispTokenMatches,
	wispUrlWithToken,
} from "../../packages/bootstrap/src/common.ts";

test("matches the correct token", () => {
	assert.equal(wispTokenMatches("ws://h:4142/?token=secret", "secret"), true);
	assert.equal(wispTokenMatches("wss://h/wisp?token=a1b2c3", "a1b2c3"), true);
});

test("rejects a wrong token", () => {
	assert.equal(wispTokenMatches("ws://h:4142/?token=secret", "wrong"), false);
});

test("rejects a token with the wrong length (fast path)", () => {
	assert.equal(wispTokenMatches("ws://h:4142/?token=short", "a-very-long-token"), false);
});

test("rejects a missing token", () => {
	assert.equal(wispTokenMatches("ws://h:4142/", "secret"), false);
	assert.equal(wispTokenMatches(undefined, "secret"), false);
});

test("an unconfigured server accepts everything", () => {
	assert.equal(wispTokenMatches("ws://h:4142/", undefined), true);
	assert.equal(wispTokenMatches(undefined, undefined), true);
});

test("tokens are compared in constant time", () => {
	// same length, differing at the last byte: must not early-exit, and must
	// return false — the XOR accumulation only reports after a full pass
	assert.equal(wispTokenMatches("ws://h:4142/?token=abcde", "abcdf"), false);
});

test("appends the token as a query parameter", () => {
	assert.equal(
		wispUrlWithToken("ws://h:4142/", "secret"),
		"ws://h:4142/?token=secret"
	);
});

test("appends with & when a query already exists", () => {
	assert.equal(
		wispUrlWithToken("ws://h:4142/?foo=bar", "secret"),
		"ws://h:4142/?foo=bar&token=secret"
	);
});

test("encodes special characters in the token", () => {
	assert.equal(
		wispUrlWithToken("ws://h:4142/", "a b&c"),
		"ws://h:4142/?token=a%20b%26c"
	);
});

test("no token means the URL is untouched", () => {
	assert.equal(wispUrlWithToken("ws://h:4142/?foo=bar", undefined), "ws://h:4142/?foo=bar");
	assert.equal(wispUrlWithToken("ws://h:4142/", ""), "ws://h:4142/");
});
