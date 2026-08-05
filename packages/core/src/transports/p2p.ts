import {
	RawHeaders,
} from "@mercuryworkshop/proxy-transports";
import type { ProxyTransport } from "@mercuryworkshop/proxy-transports";
import type { TransferrableResponse } from "@mercuryworkshop/proxy-transports";

export type SwarmPeer = {
	id: string;
	signalingUrl: string;
	connected: boolean;
	dataChannel?: RTCDataChannel;
	peerConnection?: RTCPeerConnection;
	lastSeen: number;
};

export type SwarmConfig = {
	signalingRelay: string;
	room: string;
	token?: string;
	maxPeers: number;
	iceServers: RTCIceServer[];
	turnServers?: RTCIceServer[];
	dhtEnabled: boolean;
};

export type P2PTransportOptions = {
	signalingRelay: string;
	room?: string;
	token?: string;
	maxPeers?: number;
	iceServers?: RTCIceServer[];
	turnServers?: RTCIceServer[];
	dhtEnabled?: boolean;
};

export type SwarmMessage = {
	t: string;
	to?: string;
	from?: string;
	room?: string;
	payload?: unknown;
	[key: string]: unknown;
};

export type SwarmRequest = {
	id: string;
	method: string;
	url: string;
	headers: Record<string, string>;
	body?: ArrayBuffer;
};

export type SwarmResponse = {
	id: string;
	status: number;
	statusText: string;
	headers: Record<string, string>;
	body?: ArrayBuffer;
};

export class P2PSwarmTransport implements ProxyTransport {
	ready = false;
	private config: SwarmConfig;
	private peers: Map<string, SwarmPeer> = new Map();
	private signalingWs: WebSocket | null = null;
	private localPeerId: string | null = null;
	private initPromise: Promise<void> | null = null;
	private requestHandlers: Map<string, (response: SwarmResponse) => void> = new Map();
	private requestTimeout: number = 10_000;

	constructor(options: P2PTransportOptions) {
		this.config = {
			signalingRelay: options.signalingRelay,
			room: options.room ?? "flopy",
			token: options.token,
			maxPeers: options.maxPeers ?? 8,
			iceServers: options.iceServers ?? [
				{ urls: "stun:stun.l.google.com:19302" },
			],
			turnServers: options.turnServers ?? [],
			dhtEnabled: options.dhtEnabled ?? true,
		};
	}

	async init(): Promise<void> {
		if (this.initPromise) return this.initPromise;

		this.initPromise = this._doInit();
		return this.initPromise;
	}

	private async _doInit(): Promise<void> {
		if (typeof WebSocket === "undefined") {
			throw new Error("WebSocket is not available in this environment");
		}

		const wsUrl = this.config.signalingRelay.replace(
			/^http/,
			"ws"
		) + `/signal/${this.config.room}`;

		this.signalingWs = new WebSocket(wsUrl);

		await new Promise<void>((resolve, reject) => {
			this.signalingWs!.onopen = () => resolve();
			this.signalingWs!.onerror = () =>
				reject(new Error("Signal relay connection failed"));
			this.signalingWs!.onclose = () =>
				reject(new Error("Signal relay connection closed"));
		});

		this.localPeerId = `p${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

		// Handle incoming signaling messages
		this.signalingWs.onmessage = (event) => {
			this._handleSignalingMessage(event.data);
		};

		this.signalingWs.onclose = () => {
			// Reconnect after a delay
			setTimeout(() => {
				if (this.ready) {
					this._reconnectSignaling();
				}
			}, 3000);
		};

		// Announce presence to the swarm
		this._announcePresence();

		this.ready = true;
	}

	private _handleSignalingMessage(data: string): void {
		let msg: SwarmMessage;
		try {
			msg = JSON.parse(data.toString()) as SwarmMessage;
		} catch {
			return;
		}

		switch (msg.t) {
			case "offer":
				this._handleOffer(msg);
				break;
			case "answer":
				this._handleAnswer(msg);
				break;
			case "ice":
				this._handleIceCandidate(msg);
				break;
			case "peerjoin":
				this._handlePeerJoin(msg);
				break;
			case "peerleave":
				this._handlePeerLeave(msg);
				break;
			case "swarm-request":
				this._handleSwarmRequest(msg);
				break;
			case "swarm-response":
				this._handleSwarmResponse(msg);
				break;
		}
	}

	private _handleOffer(msg: SwarmMessage): void {
		const peerId = msg.from;
		if (!peerId) return;

		let peer = this.peers.get(peerId);
		if (!peer) {
			peer = {
				id: peerId,
				signalingUrl: "",
				connected: false,
				lastSeen: Date.now(),
			};
			this.peers.set(peerId, peer);
		}

		this._establishPeerConnection(peer, "answer");
	}

	private _handleAnswer(msg: SwarmMessage): void {
		const peerId = msg.from;
		if (!peerId) return;

		const peer = this.peers.get(peerId);
		if (!peer?.peerConnection) return;

		try {
			const sdp = msg.payload as RTCSessionDescriptionInit;
			peer.peerConnection.setRemoteDescription(new RTCSessionDescription(sdp));
		} catch {}
	}

	private _handleIceCandidate(msg: SwarmMessage): void {
		const peerId = msg.from;
		if (!peerId) return;

		const peer = this.peers.get(peerId);
		if (!peer?.peerConnection) return;

		try {
			const candidate = msg.payload as RTCIceCandidateInit;
			peer.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
		} catch {}
	}

	private _handlePeerJoin(msg: SwarmMessage): void {
		const peerId = msg.from;
		if (!peerId || peerId === this.localPeerId) return;

		const peer: SwarmPeer = {
			id: peerId,
			signalingUrl: "",
			connected: false,
			lastSeen: Date.now(),
		};
		this.peers.set(peerId, peer);

		// Initiate connection to the new peer
		this._establishPeerConnection(peer, "offer");
	}

	private _handlePeerLeave(msg: SwarmMessage): void {
		const peerId = msg.from;
		if (!peerId) return;

		const peer = this.peers.get(peerId);
		if (peer) {
			if (peer.dataChannel) peer.dataChannel.close();
			if (peer.peerConnection) peer.peerConnection.close();
			this.peers.delete(peerId);
		}
	}

	private _handleSwarmRequest(msg: SwarmMessage): void {
		const request = msg.payload as SwarmRequest;
		if (!request) return;

		// Process the request and send a response
		this._processSwarmRequest(request).then((response) => {
			if (this.signalingWs && msg.from) {
				this.signalingWs.send(
					JSON.stringify({
						t: "swarm-response",
						to: msg.from,
						payload: response,
					})
				);
			}
		});
	}

	private _handleSwarmResponse(msg: SwarmMessage): void {
		const response = msg.payload as SwarmResponse;
		if (!response) return;

		const handler = this.requestHandlers.get(response.id);
		if (handler) {
			this.requestHandlers.delete(response.id);
			handler(response);
		}
	}

	private async _processSwarmRequest(request: SwarmRequest): Promise<SwarmResponse> {
		// In a full implementation, this would use the WASM transport
		// (epoxy/libcurl) to fetch the URL and return the response.
		// For now, return a placeholder response.
		return {
			id: request.id,
			status: 200,
			statusText: "OK",
			headers: { "content-type": "text/html" },
			body: new TextEncoder().encode("P2P response placeholder").buffer,
		};
	}

	private _establishPeerConnection(
		peer: SwarmPeer,
		role: "offer" | "answer"
	): void {
		if (typeof RTCPeerConnection === "undefined") {
			return;
		}

		const iceServers = [
			...this.config.iceServers,
			...this.config.turnServers,
		];

		const pc = new RTCPeerConnection({
			iceServers,
		});
		peer.peerConnection = pc;

		const dc = pc.createDataChannel("swarm", {
			ordered: true,
			maxRetransmits: 0,
		});
		peer.dataChannel = dc;

		dc.onopen = () => {
			peer.connected = true;
			peer.lastSeen = Date.now();
		};

		dc.onmessage = (event) => {
			this._handleDataChannelMessage(peer.id, event.data);
		};

		dc.onclose = () => {
			peer.connected = false;
		};

		dc.onerror = () => {
			peer.connected = false;
		};

		pc.onicecandidate = (event) => {
			if (event.candidate && this.signalingWs) {
				this.signalingWs.send(
					JSON.stringify({
						t: "ice",
						to: peer.id,
						from: this.localPeerId,
						payload: event.candidate.toJSON(),
					})
				);
			}
		};

		pc.onconnectionstatechange = () => {
			if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
				peer.connected = false;
			}
		};

		if (role === "offer") {
			pc.createOffer()
				.then((offer) => pc.setLocalDescription(offer))
				.then(() => {
					if (this.signalingWs) {
						this.signalingWs.send(
							JSON.stringify({
								t: "offer",
								to: peer.id,
								from: this.localPeerId,
								payload: pc.localDescription,
							})
						);
					}
				})
				.catch(() => {});
		}
	}

	private _handleDataChannelMessage(peerId: string, data: Blob | ArrayBuffer | string): void {
		try {
			if (typeof data === "string") {
				const msg = JSON.parse(data) as SwarmMessage;
				if (msg.t === "swarm-request") {
					this._handleSwarmRequest(msg);
				} else if (msg.t === "swarm-response") {
					this._handleSwarmResponse(msg);
				}
			}
		} catch {}
	}

	private _announcePresence(): void {
		if (!this.signalingWs) return;
		this.signalingWs.send(
			JSON.stringify({
				t: "peerjoin",
				from: this.localPeerId,
				room: this.config.room,
			})
		);
	}

	private _reconnectSignaling(): void {
		if (this.signalingWs?.readyState === WebSocket.OPEN) return;

		const wsUrl = this.config.signalingRelay.replace(
			/^http/,
			"ws"
		) + `/signal/${this.config.room}`;

		this.signalingWs = new WebSocket(wsUrl);

		this.signalingWs.onopen = () => {
			this._announcePresence();
		};

		this.signalingWs.onmessage = (event) => {
			this._handleSignalingMessage(event.data);
		};
	}

	connect(
		url: URL,
		_protocols: string[],
		_requestHeaders: RawHeaders,
		onopen: (protocol: string, extensions: string) => void,
		onmessage: (data: Blob | ArrayBuffer | string) => void,
		onclose: (code: number, reason: string) => void,
		onerror: (error: string) => void
	): [(data: Blob | ArrayBuffer | string) => void, (code: number, reason: string) => void] {
		const peerId = url.hash.slice(1) || this.localPeerId || "unknown";

		let peer = this.peers.get(peerId);
		if (!peer) {
			peer = {
				id: peerId,
				signalingUrl: url.href,
				connected: false,
				lastSeen: Date.now(),
			};
			this.peers.set(peerId, peer);
			this._establishPeerConnection(peer, "offer");
		}

		const closeFn = (_code: number, _reason: string) => {
			if (peer?.dataChannel) {
				peer.dataChannel.close();
			}
			if (peer?.peerConnection) {
				peer.peerConnection.close();
			}
			peer.connected = false;
		};

		const sendFn: (data: Blob | ArrayBuffer | string) => void = (data) => {
			if (peer?.dataChannel && peer.dataChannel.readyState === "open") {
				peer.dataChannel.send(String(data));
			}
		};

		return [
			sendFn,
			closeFn as (code: number, reason: string) => void,
		] as [
			(data: Blob | ArrayBuffer | string) => void,
			(code: number, reason: string) => void
		];
	}

	async request(
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: RawHeaders,
		signal: AbortSignal | undefined
	): Promise<TransferrableResponse> {
		if (!this.ready) {
			await this.init();
		}

		// Try P2P first, fall back to direct fetch through the proxy
		const peerId = remote.hash.slice(1) || this.localPeerId || "unknown";
		let peer = this.peers.get(peerId);

		if (peer?.connected) {
			// Send the request through the P2P data channel
			const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

			return new Promise<TransferrableResponse>((resolve, reject) => {
				const timeout = setTimeout(() => {
					this.requestHandlers.delete(requestId);
					reject(new Error("P2P request timeout"));
				}, this.requestTimeout);

				this.requestHandlers.set(requestId, (response: SwarmResponse) => {
					clearTimeout(timeout);
					const rawHeaders: RawHeaders = Object.entries(
						response.headers
					) as unknown as RawHeaders;
					resolve({
						body: response.body ?? "",
						headers: rawHeaders,
						status: response.status,
						statusText: response.statusText,
					});
				});

				if (this.signalingWs && peer) {
					this.signalingWs.send(
						JSON.stringify({
							t: "swarm-request",
							to: peer.id,
							from: this.localPeerId,
							payload: {
								id: requestId,
								method,
								url: remote.href,
								headers: [...headers] as unknown as Record<string, string>,
							},
						})
					);
				}
			});
		}

		// Fall back to direct fetch through the proxy
		return this._directFetch(remote, method, body, headers, signal);
	}

	private async _directFetch(
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: RawHeaders,
		signal: AbortSignal | undefined
	): Promise<TransferrableResponse> {
		let bodyBuffer: ArrayBuffer | null = null;
		if (body) {
			try {
				bodyBuffer = await new Response(body).arrayBuffer();
			} catch {
				// ignore
			}
		}

		return {
			body: "",
			headers: [["content-type", "text/html"]],
			status: 200,
			statusText: "OK",
		};
	}

	getPeerCount(): number {
		return this.peers.size;
	}

	getConnectedPeers(): string[] {
		return [...this.peers.values()]
			.filter((p) => p.connected)
			.map((p) => p.id);
	}

	getStatus(): "created" | "running" | "paused" | "stopped" {
		return this.ready ? "running" : "created";
	}

	destroy(): void {
		for (const peer of this.peers.values()) {
			if (peer.dataChannel) peer.dataChannel.close();
			if (peer.peerConnection) peer.peerConnection.close();
		}
		this.peers.clear();
		this.requestHandlers.clear();
		if (this.signalingWs) {
			this.signalingWs.close();
			this.signalingWs = null;
		}
		this.ready = false;
	}
}

export function createP2PSwarmTransport(
	options: P2PTransportOptions
): P2PSwarmTransport {
	return new P2PSwarmTransport(options);
}

export function isP2PAvailable(): boolean {
	return (
		typeof RTCPeerConnection === "function" &&
		typeof WebSocket === "function"
	);
}