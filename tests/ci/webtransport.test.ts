// Unit tests for the Wisp-over-WebTransport gateway client
// (packages/core/src/transports/webtransport.ts).
//
// The browser WebTransport API is not available under plain node, so the
// session is injected (the client's `sessionFactory` seam) and the protocol
// is exercised end-to-end against an in-process fake gateway that maps the
// WWT frames onto real HTTP requests to a local origin server. The frame
// codec and endpoint derivation are tested directly.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
	FrameAssembler,
	WebTransportClient,
	WT_FRAME_DATA,
	WT_FRAME_FIN,
	WT_FRAME_META,
	WT_FRAME_TEXT,
	deriveWebTransportEndpoint,
	encodeFrame,
	isWebTransportSupported,
	type GatewayWire,
	type WtSession,
} from "../../packages/core/src/transports/webtransport.ts";

// ---------------------------------------------------------------------------
// Frame codec
// ---------------------------------------------------------------------------

test("encodeFrame + FrameAssembler round-trip across arbitrary chunk splits", () => {
	const frames = [
		encodeFrame(WT_FRAME_META, new TextEncoder().encode('{"v":1}')),
		encodeFrame(WT_FRAME_DATA, new Uint8Array([1, 2, 3])),
		encodeFrame(WT_FRAME_FIN, new Uint8Array(0)),
	];
	const stream = frames.flatMap((f) => [...f]);

	const assembler = new FrameAssembler();
	const out: { flags: number; payload: Uint8Array }[] = [];
	// feed one byte at a time to stress the reassembly path
	for (const byte of stream) {
		for (const frame of assembler.push(Uint8Array.of(byte))) out.push(frame);
	}
	assert.equal(out.length, 3);
	assert.equal(out[0].flags, WT_FRAME_META);
	assert.equal(new TextDecoder().decode(out[0].payload), '{"v":1}');
	assert.equal(out[1].flags, WT_FRAME_DATA);
	assert.deepEqual([...out[1].payload], [1, 2, 3]);
	assert.equal(out[2].flags, WT_FRAME_FIN);
	assert.equal(out[2].payload.length, 0);
});

test("FrameAssembler keeps a partial length prefix across pushes", () => {
	const frame = encodeFrame(WT_FRAME_META, new TextEncoder().encode("hi"));
	const assembler = new FrameAssembler();
	assert.equal(assembler.push(frame.subarray(0, 3)).length, 0);
	assert.equal(assembler.push(frame.subarray(3)).length, 1);
});

// ---------------------------------------------------------------------------
// Endpoint derivation
// ---------------------------------------------------------------------------

test("deriveWebTransportEndpoint maps wss to https with the gateway path", () => {
	assert.equal(
		deriveWebTransportEndpoint("wss://edge.example.com/wisp/"),
		"https://edge.example.com/wt/"
	);
	assert.equal(
		deriveWebTransportEndpoint("ws://127.0.0.1:4142/wisp/", "/wt/"),
		"http://127.0.0.1:4142/wt/"
	);
	assert.equal(
		deriveWebTransportEndpoint("wss://h/wisp/", "quic"),
		"https://h/quic/"
	);
});

test("deriveWebTransportEndpoint rejects non-wisp URLs", () => {
	assert.throws(() => deriveWebTransportEndpoint("https://h/wisp/"));
	assert.throws(() => deriveWebTransportEndpoint("not a url"));
});

test("isWebTransportSupported is false in node", () => {
	assert.equal(isWebTransportSupported(), false);
});

// ---------------------------------------------------------------------------
// In-process fake gateway + real client round-trip
// ---------------------------------------------------------------------------

/** A full-duplex pair of web-stream wires. */
function duplexPair(): [GatewayWire, GatewayWire] {
	const a2b = new TransformStream<Uint8Array>();
	const b2a = new TransformStream<Uint8Array>();
	const make = (
		readable: ReadableStream<Uint8Array>,
		writable: WritableStream<Uint8Array>
	): GatewayWire => ({
		readable,
		writable,
		close() {
			void writable.close().catch(() => {});
			void readable.cancel().catch(() => {});
		},
	});
	return [make(a2b.readable, b2a.writable), make(b2a.readable, a2b.writable)];
}

type FakeSessionHandle = {
	sessionFactory: (endpoint: string) => WtSession;
	connections: number;
};

/**
 * Gateway that speaks the WWT protocol on the server side of every stream:
 * reads request metadata + body frames, performs the origin fetch with
 * node:http, and streams the response back.
 */
function fakeHttpGateway(): FakeSessionHandle {
	const state: FakeSessionHandle = {
		sessionFactory: () => {
			throw new Error("unused");
		},
		connections: 0,
	};

	state.sessionFactory = (endpoint: string): WtSession => {
		assert.ok(endpoint.startsWith("https://"));
		return {
			ready: Promise.resolve(),
			closed: new Promise(() => {}),
			close() {},
			createBidirectionalStream: async (): Promise<GatewayWire> => {
				const [clientWire, serverWire] = duplexPair();
				state.connections++;
				void serveHttpStream(serverWire);
				return clientWire;
			},
		};
	};
	return state;
}

async function serveHttpStream(wire: GatewayWire): Promise<void> {
	const reader = wire.readable.getReader();
	const writer = wire.writable.getWriter();
	const assembler = new FrameAssembler();
	let meta: any = null;
	const bodyChunks: Uint8Array[] = [];
	let metaWritten = false;

	const respond = async (res: http.ServerResponse, body: Buffer) => {
		const headers: [string, string][] = [];
		for (const [k, v] of Object.entries(res.getHeaders())) {
			if (typeof v === "string") headers.push([k, v]);
		}
		const metaPayload = new TextEncoder().encode(
			JSON.stringify({
				v: 1,
				status: res.statusCode,
				statusText: res.statusMessage ?? "",
				headers,
			})
		);
		await writer.write(encodeFrame(WT_FRAME_META, metaPayload));
		for (let i = 0; i < body.length; i += 1024) {
			await writer.write(
				encodeFrame(WT_FRAME_DATA, body.subarray(i, i + 1024))
			);
		}
		await writer.write(encodeFrame(WT_FRAME_FIN, new Uint8Array(0)));
	};

	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		for (const frame of assembler.push(value)) {
			if (frame.flags & WT_FRAME_META) {
				meta = JSON.parse(new TextDecoder().decode(frame.payload));
				if (!metaWritten && meta?.error) {
					metaWritten = true;
					await writer.write(
						encodeFrame(
							WT_FRAME_META,
							new TextEncoder().encode(
								JSON.stringify({ v: 1, status: 502, error: meta.error })
							)
						)
					);
					await writer.write(encodeFrame(WT_FRAME_FIN, new Uint8Array(0)));
				}
				continue;
			}
			if (frame.flags & WT_FRAME_FIN) {
				if (!meta) {
					await writer.close();
					return;
				}
				const url = new URL(
					`http://${meta.host}:${meta.port}${meta.path}`
				);
				const body = Buffer.concat(bodyChunks);
				const req = http.request(
					url,
					{
						method: meta.method,
						headers: Object.fromEntries(meta.headers ?? []),
					},
					(res) => {
						const chunks: Buffer[] = [];
						res.on("data", (c) => chunks.push(c));
						res.on("end", () => {
							void respond(res, Buffer.concat(chunks));
						});
					}
				);
				req.on("error", () => {
					void writer.write(
						encodeFrame(
							WT_FRAME_META,
							new TextEncoder().encode(
								JSON.stringify({ v: 1, status: 502, error: "origin fetch failed" })
							)
						)
					);
					void writer.write(encodeFrame(WT_FRAME_FIN, new Uint8Array(0)));
				});
				req.end(body);
				return;
			}
			bodyChunks.push(frame.payload);
		}
	}
	await writer.close();
}

test("full HTTP round-trip through the gateway (GET + body + headers)", async () => {
	const seen: { method: string; url: string; body: string }[] = [];
	const origin = http.createServer((req, res) => {
		let data = "";
		req.on("data", (c) => (data += c));
		req.on("end", () => {
			seen.push({ method: req.method ?? "", url: req.url ?? "", body: data });
			res.setHeader("X-Origin", "local");
			res.end(`echo:${req.method}:${req.url}:${data}`);
		});
	});
	await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
	const port = (origin.address() as AddressInfo).port;

	const gateway = fakeHttpGateway();
	const client = new WebTransportClient("wss://edge.example.com/wisp/", {
		sessionFactory: gateway.sessionFactory,
	});
	await client.init();
	assert.equal(client.ready, true);

	const url = new URL(`http://127.0.0.1:${port}/api/x?q=1`);
	const resp = await client.request(
		url,
		"POST",
		"hello-body",
		[
			["content-type", "text/plain"],
			["x-custom", "yes"],
		],
		undefined
	);

	assert.equal(resp.status, 200);
	assert.equal(
		new TextDecoder().decode(resp.body as ArrayBuffer),
		`echo:POST:/api/x?q=1:hello-body`
	);
	assert.ok(resp.headers.some(([k]) => k === "x-origin"));
	assert.equal(seen.length, 1);
	assert.equal(seen[0].method, "POST");
	assert.equal(seen[0].url, "/api/x?q=1");
	assert.equal(seen[0].body, "hello-body");
	assert.equal(gateway.connections, 1);

	client.close();
	origin.close();
});

test("client init fails cleanly when the endpoint is unreachable", async () => {
	const gateway = fakeHttpGateway();
	const client = new WebTransportClient("wss://edge.example.com/wisp/", {
		sessionFactory: (endpoint) => {
			void endpoint;
			return {
				ready: Promise.reject(new Error("connection refused")),
				closed: new Promise(() => {}),
				close() {},
				createBidirectionalStream: async () => {
					throw new Error("no session");
				},
			};
		},
	});
	await assert.rejects(() => client.init(), /connection refused/);
	assert.equal(client.ready, false);
});

test("aborting a request closes the stream and rejects", async () => {
	const origin = http.createServer((_req, res) => {
		// never respond; the abort must cancel the stream
		// keep the socket open so the server-side request lingers
		setTimeout(() => res.end(), 10_000);
	});
	await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
	const port = (origin.address() as AddressInfo).port;

	const gateway = fakeHttpGateway();
	const client = new WebTransportClient("wss://edge.example.com/wisp/", {
		sessionFactory: gateway.sessionFactory,
	});
	await client.init();

	const controller = new AbortController();
	const pending = client
		.request(new URL(`http://127.0.0.1:${port}/slow`), "GET", null, [], controller.signal)
		.then(
			() => "resolved",
			(e) => `rejected:${e instanceof Error ? e.message : String(e)}`
		);
	setTimeout(() => controller.abort(), 50);
	const outcome = await pending;
	assert.ok(outcome.startsWith("rejected:"));

	client.close();
	origin.closeAllConnections();
	origin.close();
});

// ---------------------------------------------------------------------------
// WebSocket bridging
// ---------------------------------------------------------------------------

test("websocket bridge: open, text frame, close", async () => {
	const gateway = fakeHttpGateway();
	const client = new WebTransportClient("wss://edge.example.com/wisp/", {
		sessionFactory: (endpoint: string): WtSession => {
			assert.ok(endpoint.startsWith("https://"));
			return {
				ready: Promise.resolve(),
				closed: new Promise(() => {}),
				close() {},
				createBidirectionalStream: async (): Promise<GatewayWire> => {
					const [clientWire, serverWire] = duplexPair();
					void (async () => {
						const reader = serverWire.readable.getReader();
						const writer = serverWire.writable.getWriter();
						const assembler = new FrameAssembler();
						let accepted = false;
						for (;;) {
							const { done, value } = await reader.read();
							if (done) break;
							for (const frame of assembler.push(value)) {
								if (frame.flags & WT_FRAME_META) {
									const meta = JSON.parse(
										new TextDecoder().decode(frame.payload)
									);
									if (meta.type === "ws" && !accepted) {
										accepted = true;
										await writer.write(
											encodeFrame(
												WT_FRAME_META,
												new TextEncoder().encode(
													JSON.stringify({ v: 1, ws: true, protocol: "chat" })
												)
											)
										);
									} else if (meta.wsclose !== undefined) {
										await writer.write(encodeFrame(WT_FRAME_FIN, new Uint8Array(0)));
										await writer.close();
										return;
									}
									continue;
								}
								if (frame.flags & WT_FRAME_FIN) {
									await writer.close();
									return;
								}
								// echo text frames back, twice, then close
								await writer.write(
									encodeFrame(
										frame.flags & WT_FRAME_TEXT ? WT_FRAME_TEXT : WT_FRAME_DATA,
										frame.payload
									)
								);
								await writer.write(
									encodeFrame(WT_FRAME_META, new TextEncoder().encode(JSON.stringify({ v: 1, wsclose: 1000, reason: "bye" })))
								);
								return;
							}
						}
					})();
					return clientWire;
				},
			};
		},
	});

	await client.init();
	const messages: string[] = [];
	const events: string[] = [];
	const [send, close] = client.connect(
		new URL("wss://chat.example.com/room"),
		["chat"],
		[],
		(protocol) => events.push(`open:${protocol}`),
		(data) => messages.push(typeof data === "string" ? data : "binary"),
		(code, reason) => events.push(`close:${code}:${reason}`),
		(err) => events.push(`error:${err}`)
	);
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(events, ["open:chat"]);
	send("ping");
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(messages, ["ping"]);
	close(1000, "done");
	await new Promise((r) => setTimeout(r, 20));
	assert.ok(events.some((e) => e.startsWith("close:1000")), JSON.stringify(events));

	client.close();
});
