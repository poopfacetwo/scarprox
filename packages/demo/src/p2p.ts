// p2p.ts — WebRTC P2P swarm transport (app side).
//
// The "webrtc-bridge" transport replaces the browser→wisp WebSocket leg with
// a WebRTC DataChannel to another Flopy browser running in exit-node mode.
// Two tabs rendezvous through the signaling relay (packages/bootstrap/src/
// signal.ts) over `ws(s)://<wisp-host>/signal/<room>`:
//
//   requester ──signal──► relay ──signal──► exit node
//      └────────── RTCPeerConnection + DataChannel ("flopy-p2p") ──────────┘
//
// Once the channel is open the requester speaks a compact binary wire
// protocol (HTTP request/response frames) and the exit node fetches the site
// with a REAL browser transport (epoxy/libcurl WASM — never the P2P
// transport itself, which would recurse) and streams the response back.
// Every demo tab runs an exit node, so any two tabs can route each other's
// traffic — testable by opening the demo in two tabs and selecting
// "WebRTC bridge (P2P)" in one of them.

import LibcurlClient from "@mercuryworkshop/libcurl-transport";
import { createState } from "dreamland/core";
import { demoSettingsStore } from "./store";

/** Structural subset of @mercuryworkshop/proxy-transports' public types. */
export type RawHeaders = [string, string][];
export type FetchBodyType = ReadableStream | ArrayBuffer | Blob | string;
export type TransferrableResponse = {
	body: FetchBodyType;
	headers: RawHeaders;
	status: number;
	statusText: string;
};
/** WebSocket payload types a browser transport may emit. */
export type WsData = Blob | ArrayBuffer | string;

/**
 * The transport surface the controller drives. Both the WASM transports
 * (libcurl/epoxy) and WebRTCTransport satisfy it.
 */
export type TransportLike = {
	init: () => Promise<void>;
	ready: boolean;
	request: (
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: RawHeaders,
		signal: AbortSignal | undefined
	) => Promise<TransferrableResponse>;
	connect: (
		url: URL,
		protocols: string[],
		requestHeaders: RawHeaders,
		onopen: (protocol: string, extensions: string) => void,
		onmessage: (data: WsData) => void,
		onclose: (code: number, reason: string) => void,
		onerror: (error: string) => void
	) => [(data: WsData) => void, (code: number, reason: string) => void];
};

export const P2P_ROOM = "flopy";
export const P2P_CHANNEL = "flopy-p2p";
const CONNECT_TIMEOUT_MS = 6500;

const MAX_FRAME_BYTES = 60 * 1024;

// Binary frame header on the DataChannel (big-endian):
//   [0]      u8  tag
//   [1..5)   u32 id
//   [5..9)   u32 seq
//   [9..13)  u32 len
//   [13..]   payload
const HDR = 13;
const TAG_CONTROL = 1; // payload = JSON (UTF-8)
const TAG_REQBODY = 2; // request body chunk
const TAG_RESBODY = 3; // response body chunk
const TAG_WSDATA = 4; // websocket relay payload chunk

type WireMsg = { t: string; i?: number; [k: string]: unknown };

/**
 * Copy an ArrayBufferView (possibly over a SharedArrayBuffer) into a fresh
 * ArrayBuffer-backed Uint8Array, so the wire layer can hand it to APIs that
 * demand `ArrayBufferView<ArrayBuffer>`.
 */
function bytesOf(view: ArrayBufferView): Uint8Array<ArrayBuffer> {
	return new Uint8Array(
		view.buffer,
		view.byteOffset,
		view.byteLength
	) as Uint8Array<ArrayBuffer>;
}

function encodeFrame(
	tag: number,
	id: number,
	seq: number,
	payload: Uint8Array<ArrayBuffer>
): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(HDR + payload.length);
	const dv = new DataView(out.buffer);
	out[0] = tag;
	dv.setUint32(1, id, false);
	dv.setUint32(5, seq, false);
	dv.setUint32(9, payload.length, false);
	out.set(payload, HDR);
	return out;
}

function decodeFrame(
	frame: ArrayBuffer
): {
	tag: number;
	id: number;
	seq: number;
	payload: Uint8Array<ArrayBuffer>;
} | null {
	if (frame.byteLength < HDR) return null;
	const dv = new DataView(frame);
	const tag = dv.getUint8(0);
	const id = dv.getUint32(1, false);
	const seq = dv.getUint32(5, false);
	const len = dv.getUint32(9, false);
	if (frame.byteLength !== HDR + len) return null;
	return { tag, id, seq, payload: new Uint8Array(frame, HDR, len) };
}

function concatBytes(chunks: readonly Uint8Array<ArrayBuffer>[]): ArrayBuffer {
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const out = new Uint8Array(total);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	return out.buffer;
}

/** Fully drain a request body into bytes. */
async function bodyToBytes(
	body: BodyInit | null | undefined
): Promise<Uint8Array<ArrayBuffer> | null> {
	if (body == null) return null;
	if (typeof body === "string") return new TextEncoder().encode(body);
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) return bytesOf(body);
	if (typeof Blob !== "undefined" && body instanceof Blob) {
		return new Uint8Array(await body.arrayBuffer());
	}
	if (body instanceof ReadableStream) {
		const reader = body.getReader();
		const parts: Uint8Array<ArrayBuffer>[] = [];
		let total = 0;
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value) {
				parts.push(value as Uint8Array<ArrayBuffer>);
				total += value.byteLength;
			}
		}
		const out = new Uint8Array(total);
		let at = 0;
		for (const part of parts) {
			out.set(part, at);
			at += part.byteLength;
		}
		return out;
	}
	return new Uint8Array(0);
}

// ---------------------------------------------------------------------------
// WebSocket signaling client (client side of the relay protocol in
// packages/bootstrap/src/signal.ts).
// ---------------------------------------------------------------------------

type SigHandler = (msg: Record<string, any>) => void;

class SignalClient {
	private ws: WebSocket | null = null;
	private handlers: SigHandler[] = [];

	constructor(private url: string) {}

	open(): Promise<void> {
		return new Promise((resolve, reject) => {
			try {
				const ws = new WebSocket(this.url);
				this.ws = ws;
				const timer = setTimeout(() => {
					reject(new Error("signaling relay unreachable"));
					ws.close();
				}, 8000);
				ws.onopen = () => {
					clearTimeout(timer);
					resolve();
				};
				ws.onerror = () => {
					clearTimeout(timer);
					reject(new Error("signaling relay error"));
				};
				ws.onmessage = (ev) => {
					let msg: Record<string, any>;
					try {
						msg = JSON.parse(ev.data as string);
					} catch {
						return;
					}
					for (const fn of this.handlers) fn(msg);
				};
				ws.onclose = () => {
					this.ws = null;
				};
			} catch (err) {
				reject(err as Error);
			}
		});
	}

	onMessage(fn: SigHandler): void {
		this.handlers.push(fn);
	}

	send(msg: Record<string, any>): void {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(msg));
		}
	}

	close(): void {
		try {
			this.ws?.close();
		} catch {}
		this.ws = null;
	}
}

function signalUrlFor(wispUrl: string, room: string): string {
	const u = new URL(wispUrl);
	u.pathname = `/signal/${room}`;
	return u.toString();
}

// ---------------------------------------------------------------------------
// DataChannel wire endpoint (one per open channel, both sides).
// ---------------------------------------------------------------------------

class WireConnection {
	onControl: (msg: WireMsg) => void = () => {};
	onBinary: (
		tag: number,
		id: number,
		seq: number,
		bytes: Uint8Array<ArrayBuffer>
	) => void = () => {};

	constructor(channel: RTCDataChannel) {
		channel.binaryType = "arraybuffer";
		channel.onmessage = (ev) => {
			const frame = decodeFrame(ev.data as ArrayBuffer);
			if (!frame) return;
			if (frame.tag === TAG_CONTROL) {
				let msg: WireMsg;
				try {
					msg = JSON.parse(
						new TextDecoder().decode(frame.payload)
					) as WireMsg;
				} catch {
					return;
				}
				this.onControl(msg);
			} else {
				this.onBinary(frame.tag, frame.id, frame.seq, frame.payload);
			}
		};
	}

	sendControl(msg: WireMsg): void {
		const bytes = new TextEncoder().encode(
			JSON.stringify({ ...msg, i: msg.i ?? 0 })
		);
		this.sends(encodeFrame(TAG_CONTROL, msg.i ?? 0, 0, bytes));
	}

	sendBytes(tag: number, id: number, bytes: Uint8Array<ArrayBuffer>): void {
		let seq = 0;
		for (let at = 0; at < bytes.length; at += MAX_FRAME_BYTES) {
			const chunk = bytes.subarray(at, Math.min(at + MAX_FRAME_BYTES, bytes.length));
			this.sends(encodeFrame(tag, id, seq++, chunk));
		}
	}

	private sends: (frame: Uint8Array<ArrayBuffer>) => void = () => {};

	attach(channel: RTCDataChannel): void {
		this.sends = (frame) => {
			try {
				channel.send(frame);
			} catch {}
		};
	}
}

// ---------------------------------------------------------------------------
// The transport (requester side) — a drop-in for libcurl/epoxy.
// ---------------------------------------------------------------------------

type PendingReq = {
	resolve: (v: TransferrableResponse) => void;
	reject: (e: unknown) => void;
	signal?: AbortSignal;
};

type WsCallbacks = {
	onopen: (protocol: string, extensions: string) => void;
	onclose: (code: number, reason: string) => void;
	onerror: (error: string) => void;
};

export class WebRTCTransport implements TransportLike {
	ready = false;

	private signal: SignalClient | null = null;
	private conn: RTCPeerConnection | null = null;
	private channel: RTCDataChannel | null = null;
	private wire: WireConnection | null = null;
	private myId: string | null = null;
	private exitId: string | null = null;
	private picked = false;

	private nextId = 1;
	private pending = new Map<number, PendingReq>();
	private collect = new Map<
		number,
		{ chunks: Uint8Array<ArrayBuffer>[]; total: number; got: number }
	>();
	private meta = new Map<
		number,
		{ headers: RawHeaders; status: number; statusText: string }
	>();
	private wsSinks = new Map<number, (data: WsData) => void>();
	private wsTypes = new Map<number, "str" | "bin">();
	private wsCallbacks = new Map<number, WsCallbacks>();

	private initResolve: (() => void) | null = null;
	private initReject: ((e: unknown) => void) | null = null;
	private initTimer: ReturnType<typeof setTimeout> | null = null;
	private initPromise: Promise<void> | null = null;

	constructor(
		private wispUrl: string,
		private room: string = P2P_ROOM
	) {}

	init(): Promise<void> {
		if (this.ready) return Promise.resolve();
		if (this.initPromise) return this.initPromise;
		this.initPromise = new Promise<void>((resolve, reject) => {
			this.initResolve = resolve;
			this.initReject = reject;
			this.initTimer = setTimeout(() => {
				reject(new Error("P2P init timed out: no exit peer in swarm"));
				this.teardown();
			}, CONNECT_TIMEOUT_MS);

			const signal = new SignalClient(signalUrlFor(this.wispUrl, this.room));
			this.signal = signal;
			signal.onMessage((msg) => this.onSignal(msg));
			signal.open().catch((e) => {
				this.settleInitFail(e as Error);
			});
		}).finally(() => {
			this.initPromise = null;
		});
		return this.initPromise;
	}

	/** Kick off a lazy rendezvous when something drives this transport before init(). */
	private ensureInit(): void {
		if (!this.ready && !this.initPromise) {
			void this.init().catch(() => {});
		}
	}

	private settleInitOk(): void {
		if (this.initTimer) clearTimeout(this.initTimer);
		this.initTimer = null;
		this.ready = true;
		this.initResolve?.();
		this.initResolve = null;
		this.initReject = null;
	}

	private settleInitFail(e: unknown): void {
		if (this.initTimer) clearTimeout(this.initTimer);
		this.initTimer = null;
		this.initReject?.(e);
		this.initResolve = null;
		this.initReject = null;
	}

	private onSignal(msg: Record<string, any>): void {
		switch (msg.t) {
			case "joined":
				this.myId = msg.id;
				this.signal?.send({ t: "need-exit" });
				break;
			case "peerleave":
				if (this.exitId === msg.id) {
					this.exitId = null;
					this.settleInitFail(new Error("exit peer left"));
					this.teardown();
				}
				break;
			case "exit-hello":
				if (
					typeof msg.from === "string" &&
					msg.from !== this.myId &&
					!this.exitId
				) {
					this.exitId = msg.from;
					this.pickExit();
				}
				break;
			case "answer": {
				const sdp = msg.s as RTCSessionDescriptionInit;
				if (this.conn && sdp && typeof sdp.type === "string") {
					this.conn.setRemoteDescription(sdp).catch(() => {});
				}
				break;
			}
			case "cand": {
				const c = msg.c as RTCIceCandidateInit;
				if (this.conn && c) {
					this.conn.addIceCandidate(c).catch(() => {});
				}
				break;
			}
		}
	}

	private pickExit(): void {
		if (this.picked || !this.exitId) return;
		this.picked = true;
		const target = this.exitId;
		try {
			const conn = new RTCPeerConnection({
				iceServers: [
					{ urls: "stun:stun.l.google.com:19302" },
					{ urls: "stun:stun.cloudflare.com:3478" },
				],
			});
			this.conn = conn;
			conn.onicecandidate = (ev) => {
				if (ev.candidate) {
					this.signal?.send({ to: target, t: "cand", c: ev.candidate });
				}
			};
			const channel = conn.createDataChannel(P2P_CHANNEL);
			this.channel = channel;
			const wire = new WireConnection(channel);
			wire.attach(channel);
			this.wire = wire;
			wire.onControl = (m) => this.onControl(m);
			wire.onBinary = (tag, id, seq, bytes) =>
				this.onBinary(tag, id, seq, bytes);

			channel.onopen = () => this.settleInitOk();
			channel.onclose = () => this.teardown();
			channel.onerror = () => {
				this.settleInitFail(new Error("data channel error"));
				this.teardown();
			};

			conn
				.createOffer()
				.then((offer) => conn.setLocalDescription(offer))
				.then(() => {
					this.signal?.send({
						to: target,
						t: "offer",
						s: conn.localDescription,
					});
				})
				.catch((e) => this.settleInitFail(e));
		} catch (e) {
			this.settleInitFail(e);
		}
	}

	request(
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: RawHeaders,
		signal: AbortSignal | undefined
	): Promise<TransferrableResponse> {
		this.ensureInit();
		const id = this.nextId++;
		return new Promise<TransferrableResponse>((resolve, reject) => {
			const wire = this.wire;
			if (!wire || !this.channel || this.channel.readyState !== "open") {
				reject(new Error("P2P channel not ready"));
				return;
			}
			this.pending.set(id, { resolve, reject, signal });
			void bodyToBytes(body).then(
				(bytes) => {
					wire.sendControl({
						t: "req",
						i: id,
						m: method,
						u: remote.href,
						h: headers,
						bl: bytes?.byteLength ?? 0,
					});
					if (bytes && bytes.byteLength) {
						wire.sendBytes(TAG_REQBODY, id, bytes);
					}
					wire.sendControl({ t: "reqend", i: id });
				},
				(e) => {
					this.pending.delete(id);
					reject(e);
				}
			);
			if (signal) {
				if (signal.aborted) {
					this.pending.delete(id);
					reject(new DOMException("Aborted", "AbortError"));
					return;
				}
				signal.addEventListener(
					"abort",
					() => {
						this.pending.delete(id);
						reject(new DOMException("Aborted", "AbortError"));
						wire.sendControl({ t: "abt", i: id });
					},
					{ once: true }
				);
			}
		});
	}

	connect(
		url: URL,
		protocols: string[],
		requestHeaders: RawHeaders,
		onopen: (protocol: string, extensions: string) => void,
		onmessage: (data: WsData) => void,
		onclose: (code: number, reason: string) => void,
		onerror: (error: string) => void
	): [(data: WsData) => void, (code: number, reason: string) => void] {
		const id = this.nextId++;
		this.wsCallbacks.set(id, { onopen, onclose, onerror });
		this.wsSinks.set(id, onmessage);
		this.wire?.sendControl({
			t: "wsopen",
			i: id,
			u: url.href,
			p: protocols,
			h: requestHeaders,
		});
		return [
			(data) => this.sendWsData(id, data),
			(code, reason) => {
				this.wire?.sendControl({ t: "wsclose", i: id, c: code, r: reason });
			},
		];
	}

	private sendWsData(id: number, data: WsData): void {
		let bytes: Uint8Array<ArrayBuffer>;
		let type: "str" | "bin";
		if (typeof data === "string") {
			type = "str";
			bytes = new TextEncoder().encode(data);
		} else if (data instanceof ArrayBuffer) {
			type = "bin";
			bytes = new Uint8Array(data);
		} else if (ArrayBuffer.isView(data)) {
			type = "bin";
			bytes = bytesOf(data);
		} else {
			return;
		}
		this.wire?.sendControl({ t: "wssend", i: id, type });
		this.wire?.sendBytes(TAG_WSDATA, id, bytes);
	}

	private onControl(msg: WireMsg): void {
		const id = msg.i ?? 0;
		switch (msg.t) {
			case "res": {
				this.meta.set(id, {
					headers: (msg.h as RawHeaders) ?? [],
					status: Number(msg.c ?? 200),
					statusText: String(msg.s ?? "OK"),
				});
				this.collect.set(id, {
					chunks: [],
					total: Number(msg.bl ?? 0),
					got: 0,
				});
				break;
			}
			case "resend": {
				const c = this.collect.get(id);
				const p = this.pending.get(id);
				const m = this.meta.get(id);
				if (!c || !p || !m) break;
				this.pending.delete(id);
				this.collect.delete(id);
				this.meta.delete(id);
				p.resolve({
					body: concatBytes(c.chunks),
					headers: m.headers,
					status: m.status,
					statusText: m.statusText,
				});
				break;
			}
			case "err": {
				const p = this.pending.get(id);
				if (p) {
					this.pending.delete(id);
					p.reject(new Error(String(msg.e ?? "p2p request error")));
				}
				this.collect.delete(id);
				this.meta.delete(id);
				break;
			}
			case "wsok": {
				const cb = this.wsCallbacks.get(id);
				this.wsCallbacks.delete(id);
				if (cb) {
					cb.onopen(String(msg.protocol ?? ""), String(msg.extensions ?? ""));
				}
				break;
			}
			case "wsmsg": {
				this.wsTypes.set(id, msg.type === "str" ? "str" : "bin");
				break;
			}
			case "wsclose": {
				const cb = this.wsCallbacks.get(id);
				this.wsCallbacks.delete(id);
				this.wsSinks.delete(id);
				if (cb) cb.onclose(Number(msg.c ?? 1000), String(msg.r ?? ""));
				break;
			}
			case "wserr": {
				const cb = this.wsCallbacks.get(id);
				this.wsCallbacks.delete(id);
				this.wsSinks.delete(id);
				if (cb) cb.onerror(String(msg.e ?? "websocket relay error"));
				break;
			}
		}
	}

	private onBinary(
		tag: number,
		id: number,
		_seq: number,
		bytes: Uint8Array<ArrayBuffer>
	): void {
		if (tag === TAG_RESBODY) {
			const c = this.collect.get(id);
			if (c) {
				c.chunks.push(bytes.slice());
				c.got += bytes.byteLength;
			}
			return;
		}
		if (tag === TAG_WSDATA) {
			const sink = this.wsSinks.get(id);
			if (!sink) return;
			if (this.wsTypes.get(id) === "str") {
				sink(new TextDecoder().decode(bytes));
			} else {
				sink(bytes.slice().buffer);
			}
		}
	}

	private teardown(): void {
		this.ready = false;
		for (const [, p] of this.pending) {
			p.reject(new Error("p2p transport closed"));
		}
		this.pending.clear();
		this.collect.clear();
		this.meta.clear();
		try {
			this.channel?.close();
		} catch {}
		try {
			this.conn?.close();
		} catch {}
		this.signal?.close();
		this.channel = null;
		this.conn = null;
		this.wire = null;
		this.picked = false;
		this.exitId = null;
		this.settleInitFail(new Error("p2p transport closed"));
	}
}

// ---------------------------------------------------------------------------
// The exit node (server side of the swarm).
// ---------------------------------------------------------------------------

export const p2pState = createState({
	status: "idle" as "idle" | "connecting" | "online" | "error",
	peers: 0,
	lastError: "",
});

class ExitNode {
	private signal: SignalClient | null = null;
	private myId: string | null = null;
	private peers = 0;
	private stopped = false;

	constructor(
		private signalUrl: string,
		private wispUrl: () => string,
		private upstreamFactory: (wispUrl: string) => TransportLike
	) {}

	start(): void {
		const signal = new SignalClient(this.signalUrl);
		this.signal = signal;
		p2pState.status = "connecting";
		signal.onMessage((msg) => this.onMsg(msg));
		signal.open().then(
			() => {},
			() => {
				p2pState.status = "error";
				p2pState.lastError = "signaling relay unreachable — P2P exit node offline";
				if (!this.stopped) {
					setTimeout(() => this.start(), 5000);
				}
			}
		);
	}

	private onMsg(msg: Record<string, any>): void {
		switch (msg.t) {
			case "joined": {
				this.myId = msg.id;
				this.peers = Math.max(0, (msg.count ?? 1) - 1);
				p2pState.status = "online";
				p2pState.peers = this.peers;
				this.signal?.send({ t: "exit-hello" });
				break;
			}
			case "peerjoin": {
				this.peers++;
				p2pState.peers = this.peers;
				this.signal?.send({ t: "exit-hello", to: msg.id });
				break;
			}
			case "peerleave": {
				this.peers = Math.max(0, this.peers - 1);
				p2pState.peers = this.peers;
				break;
			}
			case "need-exit": {
				if (typeof msg.from === "string") {
					this.signal?.send({ t: "exit-hello", to: msg.from });
				}
				break;
			}
			case "offer": {
				this.acceptOffer(msg);
				break;
			}
			case "cand": {
				for (const pc of this.peerConnections) {
					pc.addIceCandidate(msg.c as RTCIceCandidateInit).catch(() => {});
				}
				break;
			}
		}
	}

	private peerConnections: RTCPeerConnection[] = [];

	private acceptOffer(msg: Record<string, any>): void {
		if (typeof msg.s !== "object" || !this.myId) return;
		const from = msg.from as string;
		try {
			const conn = new RTCPeerConnection();
			this.peerConnections.push(conn);
			conn.onicecandidate = (ev) => {
				if (ev.candidate) {
					this.signal?.send({ to: from, t: "cand", c: ev.candidate });
				}
			};
			conn.ondatachannel = (ev) => {
				this.serveChannel(ev.channel);
			};
			void conn
				.setRemoteDescription(msg.s as RTCSessionDescriptionInit)
				.then(() => conn.createAnswer())
				.then((answer) => conn.setLocalDescription(answer))
				.then(() => {
					this.signal?.send({
						to: from,
						t: "answer",
						s: conn.localDescription,
					});
				})
				.catch(() => {});
		} catch {}
	}

	private serveChannel(channel: RTCDataChannel): void {
		const wire = new WireConnection(channel);
		wire.attach(channel);
		const upstream = this.upstreamFactory(this.wispUrl());
		void upstream.init().catch(() => {});

		const reqBodies = new Map<number, Uint8Array<ArrayBuffer>[]>();
		const reqPending = new Map<number, AbortController>();
		const wsSinks = new Map<number, { send: (d: WsData) => void; close: (c: number, r: string) => void }>();
		const wsTypes = new Map<number, "str" | "bin">();

		const runRequest = async (id: number, m: WireMsg): Promise<void> => {
			const ctrl = new AbortController();
			reqPending.set(id, ctrl);
			try {
				const chunks = reqBodies.get(id) ?? [];
				reqBodies.delete(id);
				const body: Uint8Array<ArrayBuffer> | null =
					chunks.length > 0 ? new Uint8Array(concatBytes(chunks)) : null;
				const resp = await upstream.request(
					new URL(String(m.u ?? "")),
					String(m.m ?? "GET"),
					body,
					(m.h as RawHeaders) ?? [],
					ctrl.signal
				);
				const bytes = await bodyToBytes(resp.body);
				wire.sendControl({
					t: "res",
					i: id,
					c: resp.status,
					s: resp.statusText,
					h: resp.headers,
					bl: bytes?.byteLength ?? 0,
				});
				if (bytes && bytes.byteLength) {
					wire.sendBytes(TAG_RESBODY, id, bytes);
				}
				wire.sendControl({ t: "resend", i: id });
			} catch (e) {
				wire.sendControl({
					t: "err",
					i: id,
					e: (e as Error).message ?? "upstream request failed",
				});
			} finally {
				reqPending.delete(id);
			}
		};

		wire.onControl = (m) => {
			const id = m.i ?? 0;
			switch (m.t) {
				case "req":
					reqBodies.set(id, []);
					break;
				case "reqend":
					void runRequest(id, m);
					break;
				case "abt":
					reqPending.get(id)?.abort();
					reqPending.delete(id);
					reqBodies.delete(id);
					break;
				case "wsopen": {
					const [send, close] = upstream.connect(
						new URL(String(m.u ?? "")),
						(m.p as string[]) ?? [],
						(m.h as RawHeaders) ?? [],
						(protocol, extensions) => {
							wire.sendControl({
								t: "wsok",
								i: id,
								protocol,
								extensions,
							});
						},
						(data) => {
							this.forwardWsData(wire, id, data);
						},
						(code, reason) => {
							wire.sendControl({ t: "wsclose", i: id, c: code, r: reason });
						},
						(error) => {
							wire.sendControl({ t: "wserr", i: id, e: error });
						}
					);
					wsSinks.set(id, { send, close });
					break;
				}
				case "wssend":
					wsTypes.set(id, m.type === "str" ? "str" : "bin");
					break;
				case "wsclose": {
					const sink = wsSinks.get(id);
					if (sink) sink.close(Number(m.c ?? 1000), String(m.r ?? ""));
					wsSinks.delete(id);
					break;
				}
			}
		};

		wire.onBinary = (tag, id, _seq, bytes) => {
			if (tag === TAG_REQBODY) {
				const list = reqBodies.get(id);
				if (list) list.push(bytes.slice());
				return;
			}
			if (tag === TAG_WSDATA) {
				const sink = wsSinks.get(id);
				if (!sink) return;
				if (wsTypes.get(id) === "str") {
					sink.send(new TextDecoder().decode(bytes));
				} else {
					sink.send(bytes.slice().buffer);
				}
			}
		};

		channel.onclose = () => {
			for (const [, ctrl] of reqPending) {
				try {
					ctrl.abort();
				} catch {}
			}
			reqPending.clear();
		};
	}

	/** Forward a Websocket payload from the upstream transport to the peer. */
	private forwardWsData(
		wire: WireConnection,
		id: number,
		data: WsData
	): void {
		if (typeof data === "string") {
			wire.sendControl({ t: "wsmsg", i: id, type: "str" });
			wire.sendBytes(TAG_WSDATA, id, new TextEncoder().encode(data));
			return;
		}
		if (data instanceof ArrayBuffer) {
			wire.sendControl({ t: "wsmsg", i: id, type: "bin" });
			wire.sendBytes(TAG_WSDATA, id, new Uint8Array(data));
			return;
		}
		if (ArrayBuffer.isView(data)) {
			wire.sendControl({ t: "wsmsg", i: id, type: "bin" });
			wire.sendBytes(TAG_WSDATA, id, bytesOf(data));
			return;
		}
		if (typeof Blob !== "undefined" && data instanceof Blob) {
			void data.arrayBuffer().then((buf) => {
				wire.sendControl({ t: "wsmsg", i: id, type: "bin" });
				wire.sendBytes(TAG_WSDATA, id, new Uint8Array(buf));
			});
		}
	}
}

let exitNode: ExitNode | null = null;

function readWispUrl(): string {
	try {
		const u = demoSettingsStore.wispUrl;
		if (u) return u;
	} catch {}
	return import.meta.env.VITE_WISP_URL ?? "ws://localhost:4142/";
}

/**
 * Start the swarm exit node for this tab. Every demo tab calls this once at
 * boot: it joins the P2P room and serves swarm requests with a real browser
 * transport (libcurl by default) — never the P2P transport itself, so swarm
 * traffic can't recurse. `upstream` can override the fetch transport.
 */
export function startExitNode(opts?: {
	wispUrl?: () => string;
	upstream?: (wispUrl: string) => TransportLike;
}): void {
	if (exitNode) return;
	const wispGetter = opts?.wispUrl ?? readWispUrl;
	exitNode = new ExitNode(
		signalUrlFor(wispGetter(), P2P_ROOM),
		wispGetter,
		opts?.upstream ??
			((wisp: string) => new LibcurlClient({ wisp }))
	);
	exitNode.start();
}