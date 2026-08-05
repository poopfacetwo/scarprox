// Wisp-over-WebTransport gateway client ("WWT").
//
// libcurl and epoxy speak HTTP to the origin from inside a WASM binary that
// carries its own TCP/TLS stack over the wisp WebSocket. A native browser
// `WebTransport` session cannot do that (the browser API only opens secure,
// QUIC-based sessions to the *endpoint you name* — it exposes no raw TCP).
// So this client does not tunnel wisp frames; it speaks a small gateway
// protocol to a WebTransport endpoint that the proxy operator runs behind a
// QUIC edge (Cloudflare / NGINX + nghttp3 / Envoy / Caddy — see
// `bootstrap/src/webtransport.ts`, which documents the same surface from the
// server side). The gateway terminates WebTransport and performs the actual
// origin fetch with the server-side TLS engine (node:tls emulation or
// curl-impersonate), then streams the response back. The browser therefore
// gets the full QUIC/UDP path to the edge ("God Tier" latency) while the
// server still owns the TLS fingerprint.
//
// Wire protocol (documented contract — any server can implement it):
//
//   Session: one WebTransport session per client. Streams are cheap in QUIC;
//   the client opens one bidirectional stream per HTTP request / WebSocket.
//
//   Frame:  u32 payload length (big-endian) | u8 flags | payload
//     flags: 0x01 META  — payload is UTF-8 JSON metadata
//           0x02 TEXT   — payload is a UTF-8 text chunk (WebSocket frames)
//           0x04 FIN    — end of message body (payload length must be 0)
//           0x00        — binary body chunk
//     Every stream starts with a client META frame, then body chunks (HTTP)
//     or DATA/TEXT frames (WebSocket), terminated by a FIN frame.
//
//   HTTP request metadata:
//     { "v":1, "type":"http", "method":"GET", "path":"/a/b", "host":"example.com",
//       "port":443, "headers":[["k","v"],...] }
//     Response metadata:
//     { "v":1, "status":200, "statusText":"OK", "headers":[[k,v],...] }
//     or { "v":1, "error":"...", "status":502 }
//
//   WebSocket metadata:
//     { "v":1, "type":"ws", "url":"wss://chat.example.com/", "protocols":["p"],
//       "headers":[["k","v"],...] }
//     Accept: { "v":1, "ws":true, "protocol":"p", "extensions":"" }
//     Close:  { "v":1, "wsclose":1000, "reason":"bye" }
//     (DATA/TEXT frames carry the payload; FIN ends the stream.)
//
// The client degrades gracefully: `init()` rejects when the browser lacks
// WebTransport, the endpoint does not exist, or the session cannot be
// established — so the demo's `auto` cascade simply skips it and falls
// through to epoxy/libcurl exactly as designed.

import type {
	ProxyTransport,
	RawHeaders,
	TransferrableResponse,
	WebSocketDataType,
} from "@mercuryworkshop/proxy-transports";

// ---------------------------------------------------------------------------
// Frame codec (pure; unit-tested in Node)
// ---------------------------------------------------------------------------

export const WT_FRAME_DATA = 0x00;
export const WT_FRAME_META = 0x01;
export const WT_FRAME_TEXT = 0x02;
export const WT_FRAME_FIN = 0x04;

export type WtFrame = {
	flags: number;
	payload: Uint8Array;
};

export function encodeFrame(flags: number, payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(4 + 1 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, payload.length);
	out[4] = flags;
	out.set(payload, 5);
	return out;
}

/**
 * Incremental frame assembler. Feed it arbitrary chunks; it emits complete
 * frames and buffers the remainder. Frames are length-prefixed so no
 * reassembly ambiguity exists.
 */
export class FrameAssembler {
	private pending = new Uint8Array(0);

	push(chunk: Uint8Array): WtFrame[] {
		const frames: WtFrame[] = [];
		let buf =
			this.pending.length === 0
				? chunk
				: (() => {
						const merged = new Uint8Array(this.pending.length + chunk.length);
						merged.set(this.pending, 0);
						merged.set(chunk, this.pending.length);
						return merged;
				  })();
		this.pending = new Uint8Array(0);
		while (buf.length >= 5) {
			const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
			const len = view.getUint32(0);
			const total = 5 + len;
			if (buf.length < total) {
				this.pending = buf.slice(0, buf.length);
				break;
			}
			frames.push({
				flags: buf[4],
				payload: buf.slice(5, total),
			});
			buf = buf.slice(total);
		}
		if (buf.length > 0) this.pending = buf;
		return frames;
	}
}

export type WtJson =
	| {
			v: 1;
			type: "http";
			method: string;
			path: string;
			host: string;
			port: number;
			headers: RawHeaders;
	  }
	| {
			v: 1;
			type: "ws";
			url: string;
			protocols: string[];
			headers: RawHeaders;
	  }
	| {
			v: 1;
			status: number;
			statusText?: string;
			headers?: RawHeaders;
			error?: string;
			ws?: boolean;
			protocol?: string;
			extensions?: string;
			wsclose?: number;
			reason?: string;
	  };

// ---------------------------------------------------------------------------
// Endpoint derivation
// ---------------------------------------------------------------------------

const DEFAULT_WT_PATH = "/wt/";

/**
 * Map a wisp URL (`wss://host:port/wisp/`) to the WebTransport endpoint the
 * QUIC edge listens on (`https://host:port/<wtPath>`). `ws://` maps to
 * `http://` (only usable from non-browser clients; browsers require https).
 */
export function deriveWebTransportEndpoint(
	wispUrl: string,
	wtPath: string = DEFAULT_WT_PATH
): string {
	let url: URL;
	try {
		url = new URL(wispUrl);
	} catch {
		throw new TypeError(`invalid wisp URL: ${wispUrl}`);
	}
	if (url.protocol !== "wss:" && url.protocol !== "ws:") {
		throw new TypeError(
			`webtransport requires a wss:// or ws:// wisp URL, got ${url.protocol}`
		);
	}
	const scheme = url.protocol === "wss:" ? "https:" : "http:";
	const path = wtPath.startsWith("/") ? wtPath : `/${wtPath}`;
	const normalized = path.endsWith("/") ? path : `${path}/`;
	return `${scheme}//${url.host}${normalized}`;
}

export function isWebTransportSupported(): boolean {
	return typeof globalThis.WebTransport === "function";
}

// ---------------------------------------------------------------------------
// Session abstraction (injectable so the client is testable in Node, where
// no native WebTransport exists)
// ---------------------------------------------------------------------------

export interface GatewayWire {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
	close(): void;
}

export interface WtSession {
	readonly ready: Promise<void>;
	readonly closed: Promise<{ code: number; reason: string }>;
	createBidirectionalStream(): Promise<GatewayWire>;
	close(opts?: { code?: number; reason?: string }): void;
}

export type WtSessionFactory = (endpoint: string) => WtSession;

class NativeWtSession implements WtSession {
	readonly ready: Promise<void>;
	readonly closed: Promise<{ code: number; reason: string }>;

	private session: WebTransport;

	constructor(endpoint: string) {
		this.session = new WebTransport(endpoint);
		this.ready = this.session.ready;
		this.closed = this.session.closed.then(
			(info) => ({ code: info?.closeCode ?? 0, reason: info?.reason ?? "" }),
			() => ({ code: 0, reason: "session failed" })
		);
	}

	async createBidirectionalStream(): Promise<GatewayWire> {
		const stream = await this.session.createBidirectionalStream();
		return {
			readable: stream.readable,
			writable: stream.writable,
			close() {
				try {
					stream.writable.close();
				} catch {
					/* already closed */
				}
			},
		};
	}

	close(opts?: { code?: number; reason?: string }): void {
		this.session.close(opts);
	}
}

export const nativeWtSessionFactory: WtSessionFactory = (endpoint) =>
	new NativeWtSession(endpoint);

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

const INIT_TIMEOUT_MS = 3_000;
const META_CHUNK_LIMIT = 1_000_000;

export type WebTransportClientOptions = {
	/** Gateway path on the edge (default "/wt/", matching SCRAMJET_WT_PATH). */
	wtPath?: string;
	/** Override the endpoint entirely (must be https://). */
	endpoint?: string;
	/** Test seam: custom session factory. */
	sessionFactory?: WtSessionFactory;
};

export class WebTransportClient implements ProxyTransport {
	ready = false;

	private readonly wispUrl: string;
	private readonly opts: WebTransportClientOptions;
	private session: WtSession | null = null;
	private initPromise: Promise<void> | null = null;
	private initReject: ((e: unknown) => void) | null = null;
	private teardownHandlers: Array<() => void> = [];

	constructor(wispUrl: string, opts: WebTransportClientOptions = {}) {
		this.wispUrl = wispUrl;
		this.opts = opts;
	}

	get endpoint(): string {
		if (this.opts.endpoint) return this.opts.endpoint;
		return deriveWebTransportEndpoint(this.wispUrl, this.opts.wtPath);
	}

	init(): Promise<void> {
		if (this.ready) return Promise.resolve();
		if (this.initPromise) return this.initPromise;
		this.initPromise = new Promise<void>((resolve, reject) => {
			if (!isWebTransportSupported()) {
				reject(new Error("WebTransport is not available in this browser"));
				return;
			}
			const factory =
				this.opts.sessionFactory ?? nativeWtSessionFactory;
			let session: WtSession;
			try {
				session = factory(this.endpoint);
			} catch (e) {
				reject(e as Error);
				return;
			}
			this.session = session;
			this.initReject = reject;

			const timer = setTimeout(() => {
				reject(new Error(`WebTransport init timed out for ${this.endpoint}`));
			}, INIT_TIMEOUT_MS);

			const teardown = () => {
				this.ready = false;
				this.initReject?.(new Error("WebTransport session closed"));
				this.initReject = null;
			};
			this.teardownHandlers.push(teardown);
			void session.closed.then(teardown, teardown);

			session.ready.then(
				() => {
					clearTimeout(timer);
					if (this.session !== session) return;
					this.ready = true;
					this.initReject = null;
					resolve();
				},
				(e) => {
					clearTimeout(timer);
					reject(
						e instanceof Error
							? e
							: new Error(`WebTransport connection failed: ${String(e)}`)
					);
				}
			);
		}).finally(() => {
			this.initPromise = null;
		});
		return this.initPromise;
	}

	close(): void {
		this.session?.close({ code: 0, reason: "client close" });
		this.session = null;
		this.ready = false;
	}

	private async ensureSession(): Promise<WtSession> {
		await this.init();
		if (!this.session || !this.ready) {
			throw new Error("WebTransport session is not established");
		}
		return this.session;
	}

	private async writeFrameTo(
		wire: GatewayWire,
		flags: number,
		payload: Uint8Array
	): Promise<void> {
		const writer = wire.writable.getWriter();
		try {
			await writer.write(encodeFrame(flags, payload));
		} finally {
			writer.releaseLock();
		}
	}

	private writeMeta(wire: GatewayWire, json: WtJson): void {
		const payload = new TextEncoder().encode(JSON.stringify(json));
		void this.writeFrameTo(wire, WT_FRAME_META, payload);
	}

	private async writeBodyChunk(
		wire: GatewayWire,
		chunk: Uint8Array
	): Promise<void> {
		for (let offset = 0; offset < chunk.length; ) {
			const end = Math.min(offset + 64 * 1024, chunk.length);
			await this.writeFrameTo(
				wire,
				WT_FRAME_DATA,
				chunk.subarray(offset, end)
			);
			offset = end;
		}
	}

	private async writeFin(wire: GatewayWire): Promise<void> {
		await this.writeFrameTo(wire, WT_FRAME_FIN, new Uint8Array(0));
	}

	/**
	 * Read frames from the wire until the first META frame arrives; returns
	 * the parsed metadata (kept under META_CHUNK_LIMIT to bound memory).
	 */
	private async readMeta(wire: GatewayWire): Promise<WtJson> {
		const reader = wire.readable.getReader();
		const assembler = new FrameAssembler();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					throw new Error("WebTransport stream ended before response metadata");
				}
				for (const frame of assembler.push(value)) {
					if (frame.flags & WT_FRAME_META) {
						if (frame.payload.length > META_CHUNK_LIMIT) {
							throw new Error("response metadata too large");
						}
						return JSON.parse(
							new TextDecoder().decode(frame.payload)
						) as WtJson;
					}
				}
			}
		} finally {
			reader.releaseLock();
		}
	}

	private async readAllBody(wire: GatewayWire): Promise<Uint8Array> {
		const reader = wire.readable.getReader();
		const assembler = new FrameAssembler();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				for (const frame of assembler.push(value)) {
					if (frame.flags & WT_FRAME_META) {
						throw new Error("unexpected metadata frame inside response body");
					}
					if (frame.flags & WT_FRAME_FIN) {
						reader.cancel();
						return concatChunks(chunks);
					}
					chunks.push(frame.payload);
					total += frame.payload.length;
					if (total > 128 * 1024 * 1024) {
						throw new Error("response body exceeds 128 MiB limit");
					}
				}
			}
			return concatChunks(chunks);
		} finally {
			reader.releaseLock();
		}
	}

	async request(
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: RawHeaders,
		signal: AbortSignal | undefined
	): Promise<TransferrableResponse> {
		const session = await this.ensureSession();
		const wire = await session.createBidirectionalStream();
		const abort = () => {
			wire.close();
			void wire.readable.cancel().catch(() => {});
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			this.writeMeta(wire, {
				v: 1,
				type: "http",
				method,
				path: remote.pathname + remote.search,
				host: remote.hostname,
				port: remote.port ? Number(remote.port) : remote.protocol === "https:" ? 443 : 80,
				headers,
			});

			if (body != null) {
				if (body instanceof ReadableStream) {
					const reader = body.getReader();
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						await this.writeBodyChunk(wire, value);
					}
				} else if (typeof body === "string") {
					await this.writeBodyChunk(
						wire,
						new TextEncoder().encode(body)
					);
				} else if (body instanceof ArrayBuffer) {
					await this.writeBodyChunk(wire, new Uint8Array(body));
				} else if (ArrayBuffer.isView(body)) {
					await this.writeBodyChunk(
						wire,
						new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
					);
				} else {
					// Blob / FormData / URLSearchParams
					const buf = await new Response(body).arrayBuffer();
					await this.writeBodyChunk(wire, new Uint8Array(buf));
				}
			}
			await this.writeFin(wire);

			const meta = await this.readMeta(wire);
			if (meta.error) {
				throw new Error(
					`WebTransport gateway error (${meta.status ?? 502}): ${meta.error}`
				);
			}
			const bodyBytes = await this.readAllBody(wire);
			return {
				body: bodyBytes.buffer as ArrayBuffer,
				headers: meta.headers ?? [],
				status: meta.status ?? 502,
				statusText: meta.statusText ?? "",
			};
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	connect(
		url: URL,
		protocols: string[],
		requestHeaders: RawHeaders,
		onopen: (protocol: string, extensions: string) => void,
		onmessage: (data: WebSocketDataType) => void,
		onclose: (code: number, reason: string) => void,
		onerror: (error: string) => void
	): [(data: WebSocketDataType) => void, (code: number, reason: string) => void] {
		let wire: GatewayWire | null = null;
		let sentClose = false;

		const close = (code: number, reason: string) => {
			if (!wire || sentClose) return;
			sentClose = true;
			this.writeMeta(wire, { v: 1, wsclose: code, reason });
			void this.writeFin(wire);
			onclose(code, reason);
		};

		void (async () => {
			try {
				const session = await this.ensureSession();
				wire = await session.createBidirectionalStream();
				this.writeMeta(wire, {
					v: 1,
					type: "ws",
					url: url.toString(),
					protocols,
					headers: requestHeaders,
				});

				const meta = await this.readMeta(wire);
				if (meta.error) {
					onerror(meta.error);
					onclose(1006, meta.error);
					return;
				}
				if (meta.ws) {
					onopen(meta.protocol ?? "", meta.extensions ?? "");
				}

				const reader = wire.readable.getReader();
				const assembler = new FrameAssembler();
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					for (const frame of assembler.push(value)) {
						if (frame.flags & WT_FRAME_META) {
							const json = JSON.parse(
								new TextDecoder().decode(frame.payload)
							) as WtJson;
							if (json.wsclose !== undefined) {
								reader.cancel();
								if (!sentClose) onclose(json.wsclose, json.reason ?? "");
								return;
							}
							continue;
						}
						if (frame.flags & WT_FRAME_FIN) {
							reader.cancel();
							if (!sentClose) onclose(1000, "stream finished");
							return;
						}
						if (frame.flags & WT_FRAME_TEXT) {
							onmessage(new TextDecoder().decode(frame.payload));
						} else {
							onmessage(frame.payload.buffer as ArrayBuffer);
						}
					}
				}
				if (!sentClose) onclose(1006, "stream closed by gateway");
			} catch (e) {
				onerror(e instanceof Error ? e.message : String(e));
				if (!sentClose) onclose(1006, "websocket bridge failed");
			}
		})();

		return [send, close];
	}
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
	if (chunks.length === 0) return new Uint8Array(0);
	let total = 0;
	for (const c of chunks) total += c.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.length;
	}
	return out;
}
