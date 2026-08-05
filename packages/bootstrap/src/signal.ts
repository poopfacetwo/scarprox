// signal.ts — WebRTC signaling relay for the P2P swarm.
//
// The demo's "webrtc-bridge" transport replaces the browser→wisp WebSocket
// leg with a WebRTC DataChannel to another Flopy browser ("exit node"), so a
// page can be proxied through any peer that has a working transport instead
// of depending on one server. WebRTC needs a rendezvous point for offers,
// answers and ICE candidates, and that tidy existence is what this module
// provides: a tiny WebSocket relay where peers meet in a named room.
//
//   - Upgrade protocol:  ws(s)://<wisp-host>/signal/<room>?token=…
//     (shares the wisp token/query so token-gated deployments work verbatim)
//   - Each member gets a server-assigned id (`{t:"joined", id,…}`).
//   - Messages carrying a `to` field are delivered only to that member
//     (stamped with the sender's `from`); anything else is broadcast to the
//     whole room except the sender. Runs entirely in memory — no state is
//     persisted across restarts.

import { WebSocket, WebSocketServer } from "ws";
import type { ServerResponse } from "node:http";

const DEFAULT_ROOM = "flopy";

export type SignalMessage = {
	t: string;
	to?: string;
	from?: string;
	room?: string;
	[key: string]: unknown;
};

const rooms = new Map<string, Map<string, WebSocket>>();
let nextPeerId = 1;

export function createSignalRelay(): WebSocketServer {
	return new WebSocketServer({ noServer: true });
}

function sendJson(ws: WebSocket, msg: SignalMessage): void {
	if (ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify(msg));
	}
}

function joinRoom(ws: WebSocket, room: string): void {
	let members = rooms.get(room);
	if (!members) {
		members = new Map();
		rooms.set(room, members);
	}

	const id = `p${nextPeerId++}`;
	members.set(id, ws);

	// The new member learns its own id and who is already here.
	sendJson(ws, {
		t: "joined",
		id,
		room,
		count: members.size,
		ids: [...members.keys()].filter((key) => key !== id),
	});
	// Existing members learn about the newcomer so they can target it.
	for (const [otherId, socket] of members) {
		if (socket !== ws) {
			sendJson(socket, { t: "peerjoin", id, count: members.size, to: otherId });
		}
	}

	ws.on("message", (data) => {
		let msg: SignalMessage;
		try {
			msg = JSON.parse(data.toString()) as SignalMessage;
		} catch {
			return;
		}
		// Targeted message: deliver to that one member + stamp sender id.
		if (typeof msg.to === "string" && members.has(msg.to)) {
			const target = members.get(msg.to)!;
			if (target !== ws) {
				sendJson(target, { ...msg, from: id });
			}
			return;
		}
		// Peer list request, answered to the asker only.
		if (msg.t === "list") {
			sendJson(ws, {
				t: "peers",
				room,
				ids: [...members.keys()].filter((key) => key !== id),
			});
			return;
		}
		// Broadcast to everyone except the sender.
		for (const [otherId, socket] of members) {
			if (socket !== ws) {
				sendJson(socket, { ...msg, from: id });
			}
		}
	});

	ws.on("close", () => {
		members.delete(id);
		if (!members.size) rooms.delete(room);
		for (const [otherId, socket] of members) {
			sendJson(socket, { t: "peerleave", id, count: members.size, to: otherId });
		}
	});
	ws.on("error", () => {});
}

/**
 * Route an HTTP upgrade to the signal relay when the path is `/signal/…`.
 * Returns true when the request was consumed. `authorize` is called with the
 * raw request URL (including query) so token-gated servers can enforce the
 * same secret used by the wisp tunnel.
 */
export function handleSignalUpgrade(
	relay: WebSocketServer,
	req: any,
	socket: any,
	head: Buffer,
	authorize: (requestUrl: string) => boolean
): boolean {
	if (!req?.url) return false;
	try {
		const url = new URL(req.url, "http://localhost");
		if (!url.pathname.startsWith("/signal/")) return false;
		if (!authorize(req.url)) {
			socket.write(
				"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
			);
			socket.destroy();
			return true;
		}
		const room = url.pathname.slice("/signal/".length) || DEFAULT_ROOM;
		relay.handleUpgrade(req, socket, head, (ws) => {
			joinRoom(ws, room);
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Plain-HTTP snapshot used for observability (peer counts per room), so the
 * demo can show "N peer(s) online" without holding a socket open.
 */
export function handleSignalInfo(
	req: { url?: string },
	res: ServerResponse
): boolean {
	if (req.url !== "/signal/info") return false;
	res.writeHead(200, { "Content-Type": "application/json" });
	const data: Record<string, { peers: number; ids: string[] }> = {};
	for (const [room, members] of rooms) {
		data[room] = { peers: members.size, ids: [...members.keys()] };
	}
	res.end(JSON.stringify(data));
	return true;
}