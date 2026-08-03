import { BareResponse } from "@mercuryworkshop/proxy-transports";
import {
	BodyType,
	ScramjetFetchHandler,
	ScramjetFetchParsed,
	ScramjetFetchRequest,
} from ".";
import {
	flagEnabled,
	isHtmlMimeType,
	isJavascriptMimeType,
	rewriteCss,
	rewriteHtml,
	rewriteJs,
	rewriteWorkers,
} from "@/shared";
import { StreamingHtmlRewriter } from "@/shared/rewriters/html";
import { sniffEncoding } from "@/shared/sniffEncoding";
import { _TextDecoder, _TextEncoder } from "@/shared/snapshot";

/**
 * Responses larger than this (and non-document) are streamed through
 * untouched instead of being buffered and rewritten. A 50MB JS bundle is
 * rare, costs a full copy in memory, and its URLs are usually already
 * rewritten at the HTML level. The body passes through; the load URL that
 * referenced it was rewritten earlier.
 */
const MAX_BUFFERED_REWRITE_BYTES = 8 * 1024 * 1024;

function isTooLargeToRewrite(response: BareResponse): boolean {
	const contentLength = response.headers.get("content-length");
	if (contentLength === null) return false;
	const bytes = Number(contentLength);
	return Number.isFinite(bytes) && bytes > MAX_BUFFERED_REWRITE_BYTES;
}

export async function rewriteBody(
	handler: ScramjetFetchHandler,
	request: ScramjetFetchRequest,
	parsed: ScramjetFetchParsed,
	response: BareResponse
): Promise<BodyType> {
	switch (parsed.destination) {
		case "iframe":
		case "document":
			if (isHtmlMimeType(response.headers.get("content-type") ?? "")) {
				// The network response is a live stream: rewrite it
				// incrementally instead of buffering the whole document in
				// memory. Only the currently-open tag is held back, so
				// latency-to-first-byte for the frame and peak memory in the
				// controller both improve dramatically for large SSR pages.
				if (
					typeof ReadableStream !== "undefined" &&
					response.body instanceof ReadableStream
				) {
					return rewriteHtmlStream(handler, parsed, response);
				}

				const buf = await response.arrayBuffer();
				const bytes = new Uint8Array(buf);
				const encoding = sniffEncoding(
					bytes,
					response.headers.get("content-type")
				);
				const htmlContent = new _TextDecoder(encoding).decode(bytes);

				return rewriteHtml(htmlContent, handler.context, parsed.meta, {
					loadScripts: true,
					inline: true,
					source: parsed.url.href,
					headers: response.rawHeaders,
					// reasonably confident that a document fetch is impossible without a client
					history: parsed.trackedClient!.history,
				});
			} else {
				return response.body;
			}
		case "script": {
			// do not attempt to rewrite a 404 response
			if (response.ok) {
				// very large non-document responses are streamed through
				// untouched (see isTooLargeToRewrite); a huge bundle is not
				// worth buffering twice just to rewrite embedded URLs
				if (isTooLargeToRewrite(response)) {
					return response.body;
				}

				const ct = response.headers.get("content-type");
				// don't rewrite invalid module scripts when the server declares a non-JS type
				if (parsed.isModule && ct && !isJavascriptMimeType(ct)) {
					return response.body;
				}

				let rewritten = rewriteJs(
					new Uint8Array(await response.arrayBuffer()),
					response.url,
					handler.context,
					parsed.meta,
					parsed.isModule
				);

				if (
					flagEnabled("debugSourceURL", handler.context, parsed.meta.origin)
				) {
					if (rewritten instanceof Uint8Array) {
						rewritten = new TextDecoder().decode(rewritten);
					}
					rewritten += `\n//# sourceURL=${parsed.url.href}`;
				}

				return rewritten as unknown as ArrayBuffer;
			}
			return response.body;
		}
		case "style":
			if (isTooLargeToRewrite(response)) return response.body;
			return rewriteCss(await response.text(), handler.context, parsed.meta);
		case "sharedworker":
		case "worker":
			if (isTooLargeToRewrite(response)) return response.body;
			return rewriteWorkers(
				new Uint8Array(await response.arrayBuffer()),
				response.url,
				handler.context,
				parsed.meta,
				parsed.isModule
			);
		default:
			return response.body;
	}
}

/**
 * Incrementally rewrite an HTML network response, streaming it through the
 * `StreamingHtmlRewriter` and only ever holding back the currently-open tag
 * (plus whatever the browser needs before inject-script placement is known).
 *
 * This is the network-response counterpart to the buffered `rewriteHtml`
 * path: large server-rendered documents no longer get fully buffered in
 * controller memory, and the rewritten body starts flowing to the service
 * worker (and the frame) as soon as the first completed elements exist.
 *
 * Encoding is handled like the buffered path — BOM / Content-Type charset /
 * byte-stream prescan — but sniffed from the head of the stream, and
 * multi-byte characters split across chunks are handled via a streaming
 * TextDecoder.
 */
export function rewriteHtmlStream(
	handler: ScramjetFetchHandler,
	parsed: ScramjetFetchParsed,
	response: BareResponse
): ReadableStream<Uint8Array<ArrayBufferLike>> {
	const source = response.body as ReadableStream<Uint8Array<ArrayBufferLike>>;
	const reader = source.getReader();
	const encoder = new _TextEncoder();

	let sniffBuffer = new Uint8Array(0);
	let decoder: _TextDecoder | null = null;
	let rewriter: StreamingHtmlRewriter | null = null;

	let __dbgIn = 0;
	let __dbgOut = 0;
	const __dbgLog = (msg: string) => {
		try {
			(console as any).log("[stream-dbg]", parsed.url.href.slice(0, 60), msg);
		} catch {}
	};

	return new ReadableStream<Uint8Array<ArrayBufferLike>>({
		start(controller) {
			rewriter = new StreamingHtmlRewriter(handler.context, parsed.meta, {
				loadScripts: true,
				inline: true,
				source: parsed.url.href,
				headers: response.rawHeaders,
				history: parsed.trackedClient?.history,
			}, (chunk) => {
				__dbgOut += chunk.length;
				controller.enqueue(encoder.encode(chunk));
			});
		},
		async pull(controller) {
			let value: Uint8Array | undefined;
			try {
				const r = await reader.read();
				value = r.value;
				if (r.done) {
					__dbgLog(`READ-DONE totalIn=${__dbgIn} totalOut=${__dbgOut}`);
					// Stream ended before enough bytes were sniffed: decode what
					// we buffered with the encoding we could determine.
					if (!decoder) {
						const encoding = sniffEncoding(
							sniffBuffer,
							response.headers.get("content-type")
						);
						decoder = new _TextDecoder(encoding);
						const head = decoder.decode(sniffBuffer, { stream: true });
						if (head) rewriter!.write(head);
					}
					const trailing = decoder.decode();
					if (trailing) rewriter!.write(trailing);
					rewriter!.end();
					__dbgLog(`REWRITE-END totalIn=${__dbgIn} totalOut=${__dbgOut}`);
					controller.close();
					__dbgLog(`STREAM-CLOSED totalIn=${__dbgIn} totalOut=${__dbgOut}`);
					return;
				}
			} catch (e) {
				__dbgLog(`READ-EXC totalIn=${__dbgIn} totalOut=${__dbgOut} ${(e as Error)?.message ?? e}`);
				throw e;
			}

			__dbgIn += (value as Uint8Array).length;
			if (__dbgIn < 1048576 && __dbgIn % 65536 < 4096) {
				__dbgLog(`READ chunk=${(value as Uint8Array).length} totalIn=${__dbgIn} totalOut=${__dbgOut}`);
			}

			if (decoder) {
				const text = decoder.decode(value as Uint8Array, { stream: true });
				if (text) rewriter!.write(text);
				return;
			}

			// Still sniffing: accumulate until we have a full lookahead
			// window, then lock in the encoding and flush everything.
			const combined = new Uint8Array(sniffBuffer.length + value.length);
			combined.set(sniffBuffer);
			combined.set(value, sniffBuffer.length);
			sniffBuffer = combined;

			if (sniffBuffer.length >= 1024) {
				const encoding = sniffEncoding(
					sniffBuffer,
					response.headers.get("content-type")
				);
				decoder = new _TextDecoder(encoding);
				const head = decoder.decode(sniffBuffer, { stream: true });
				if (head) rewriter!.write(head);
				sniffBuffer = new Uint8Array(0);
			}
		},
		async cancel(reason) {
			try {
				await reader.cancel(reason);
			} catch {
				// ignore; the consumer is already gone
			}
		},
	});
}
