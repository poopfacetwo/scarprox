import { flagEnabled, ScramjetContext } from "@/shared";
import { URLMeta } from "@rewriters/url";
import { applyPreheal, reportPrehealHits } from "@/shared/preheal";

import { getRewriter, JsRewriterOutput } from "@rewriters/wasm";
import {
    Array_from,
    TextDecoder_decode,
    TextEncoder_encode,
    _RegExp,
    _Uint8Array,
    Object_keys,
    Performance_now,
} from "../snapshot";

// eslint-disable-next-line scramjet-core/no-globals
Error.stackTraceLimit = 50;

type RewriterResult = {
    js: string | Uint8Array;
    map: Uint8Array | null;
    tag: string;
    errors: string[];
};

function rewriteJsWasm(
    input: string | Uint8Array,
    source: string | null,
    context: ScramjetContext,
    meta: URLMeta,
    isModule: boolean
): RewriterResult {
    const [rewriter, ret] = getRewriter(context, meta);

    const flagsobj = {};
    for (const flag of Object_keys(context.config.flags)) {
        flagsobj[flag] = flagEnabled(flag as any, context, meta.base);
    }

    try {
        let out: JsRewriterOutput;
        const before = Performance_now();
        if (typeof input === "string") {
            out = rewriter.rewrite_js(
                {
                    ...context.config.globals,
                    prefix: context.prefix.pathname,
                },
                flagsobj,
                context.interface.codecEncode,
                input,
                meta.base.href,
                source || "(unknown)",
                isModule
            );
        } else {
            out = rewriter.rewrite_js_bytes(
                {
                    ...context.config.globals,
                    prefix: context.prefix.pathname,
                },
                flagsobj,
                context.interface.codecEncode,
                input,
                meta.base.href,
                source || "(unknown)",
                isModule
            );
        }

        if (flagEnabled("rewriterLogs", context, meta.base)) {
            dbg.time(meta, before, `oxc rewrite for "${source || "(unknown)"}"`);
        }

        const { js, map, scramtag, errors } = out;

        return {
            js: typeof input === "string" ? TextDecoder_decode(js) : js,
            tag: scramtag,
            map,
            errors,
        };
    } finally {
        ret();
    }
}

/**
 * Predictive pre-healing gate: when the `preheal` flag is enabled, run the
 * anti-iframe heuristic scanner (and any cached app/LLM patches) over the
 * raw source BEFORE handing it to the WASM rewriter, so the rewriter sees
 * already-healed JS. Bytes are decoded textually first so the string-only
 * scanner applies, then re-encoded to preserve the input type. Never throws;
 * any scanner failure passes the original source through untouched.
 */
function prehealInput(
    js: string | Uint8Array,
    url: string | null,
    context: ScramjetContext,
    meta: URLMeta
): string | Uint8Array {
    if (!flagEnabled("preheal", context, meta.base)) return js;
    try {
        const text = typeof js === "string" ? js : TextDecoder_decode(js);
        const healed = applyPreheal(text, url);
        reportPrehealHits(url, healed.hits);
        if (healed.hits.length === 0) return js;
        return typeof js === "string" ? healed.source : TextEncoder_encode(healed.source);
    } catch {
        return js;
    }
}

export function rewriteJs(
    js: string | Uint8Array,
    url: string | null,
    context: ScramjetContext,
    meta: URLMeta,
    isModule = false
): string | Uint8Array {
    try {
        const res = rewriteJsWasm(prehealInput(js, url, context, meta), url, context, meta, isModule);
        let newjs = res.js;

        if (flagEnabled("sourcemaps", context, meta.base)) {
            const pushmap = globalThis[context.config.globals.pushsourcemapfn];
            if (pushmap) {
                pushmap(Array_from(res.map), res.tag);
            } else {
                if (typeof newjs !== "string") {
                    newjs = TextDecoder_decode(newjs);
                }
                const sourcemapfn = `${context.config.globals.pushsourcemapfn}([${res.map.join(",")}], "${res.tag}");`;

                const strictMode = new _RegExp(/^\s*(['"])use strict\1;?/);
                if (strictMode.test(newjs)) {
                    newjs = newjs.replace(strictMode, `$&\n${sourcemapfn}`);
                } else {
                    newjs = `${sourcemapfn}\n${newjs}`;
                }
            }
        }

        if (flagEnabled("rewriterLogs", context, meta.base)) {
            for (const error of res.errors) {
                dbg.error("oxc parse error", error);
            }
        }

        return newjs;
    } catch (err: any) {
        dbg.warn(
            "failed rewriting js for",
            url || "(unknown)",
            err.message,
            typeof js !== "string" ? TextDecoder_decode(js) : js
        );
        // Always return the original JS if it fails to rewrite, instead of crashing the request.
        return js;
    }
}
