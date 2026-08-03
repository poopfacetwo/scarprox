import { ScramjetClient } from "@client/index";

// WebRTC fingerprinting/privacy shim.
//
// A proxied page can create an RTCPeerConnection and read the ICE candidates
// it gathers; host candidates embed the user's real local IP address (and
// sometimes the public one), leaking identity even though the page itself is
// sandboxed. When `blockWebRTC` is enabled we let the connection work
// (media + data channels still function) but:
//
//   - `onicecandidate` handlers and "icecandidate" listeners never receive
//     candidates that carry a real address (non-mDNS host candidates),
//   - `localDescription` / `pendingLocalDescription` /
//     `currentLocalDescription` getters return SDP with those candidate
//     lines replaced by a dummy.

const MDNS_HOST_RE = /\.local$/;

function isLeakyCandidate(candidate: string): boolean {
	if (!candidate) return false;
	// server-reflexive / relay candidates don't leak the user's local address.
	const typ = /\btyp\s+(\S+)/.exec(candidate);
	if (typ && typ[1] !== "host") return false;
	// mDNS-masked host candidates (Chrome's default) are already anonymous.
	if (MDNS_HOST_RE.test(candidate)) return false;
	return true;
}

const DUMMY_HOST_CANDIDATE =
	"a=candidate:0 1 UDP 1 0.0.0.0 9 typ host generation 0";

function scrubSdp(sdp: string): string {
	return sdp.replace(/a=candidate:[^\r\n]*/g, (line) => {
		if (/\btyp\s+host\b/.test(line) && !MDNS_HOST_RE.test(line)) {
			return DUMMY_HOST_CANDIDATE;
		}
		return line;
	});
}

function scrubDescription(desc: RTCSessionDescription | null): RTCSessionDescription | null {
	if (!desc || typeof desc.sdp !== "string") return desc;
	return new desc.constructor(desc.type, scrubSdp(desc.sdp));
}

export function enabled(client: ScramjetClient): boolean {
	return client.flagEnabled("blockWebRTC");
}

export default function (client: ScramjetClient) {
	client.Proxy("RTCPeerConnection", {
		construct(ctx) {
			const real = ctx.call();
			if (!real) return real;

			let userHandler: ((ev: RTCPeerConnectionIceEvent) => void) | null =
				null;

			const realHandler = (ev: RTCPeerConnectionIceEvent) => {
				if (
					ev.candidate &&
					isLeakyCandidate(ev.candidate.candidate)
				) {
					// drop the event entirely: the page never learns the address
					return;
				}
				if (userHandler) userHandler(ev);
			};

			const wrapped = new Proxy(real, {
				get(target, prop) {
					switch (prop) {
						case "onicecandidate":
							return userHandler;
						case "localDescription":
						case "currentLocalDescription":
						case "pendingLocalDescription":
						case "remoteDescription":
							return scrubDescription(Reflect.get(target, prop));
						case "addEventListener":
						case "removeEventListener": {
							const original = Reflect.get(target, prop);
							return (type: string, listener: any, options?: any) => {
								if (type === "icecandidate" && typeof listener === "function") {
									return original.call(target, type, (ev: RTCPeerConnectionIceEvent) => {
										if (
											ev.candidate &&
											isLeakyCandidate(ev.candidate.candidate)
										) {
											return;
										}
										listener(ev);
									}, options);
								}
								return original.call(target, type, listener, options);
							};
						}
						default:
							return Reflect.get(target, prop);
					}
				},
				set(target, prop, value) {
					if (prop === "onicecandidate") {
						userHandler = value;
						Reflect.set(target, prop, value ? realHandler : null);
						return true;
					}
					return Reflect.set(target, prop, value);
				},
			});

			return ctx.return(wrapped);
		},
	});
}
