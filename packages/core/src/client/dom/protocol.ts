import { ScramjetClient } from "@client/index";

export default function (client: ScramjetClient) {
	// In permissive mode sites are allowed to register protocol handlers
	// themselves (their URLs get rewritten by the normal machinery anyway).
	// In strict/balanced mode we refuse, because a handler registration is a
	// persistent, cross-session side effect on the user's browser that a
	// proxied page should not be able to create.
	if (client.config.securityLevel === "permissive") return;

	client.Proxy("Navigator.prototype.registerProtocolHandler", {
		apply(ctx) {
			ctx.return();
		},
	});
	client.Proxy("Navigator.prototype.unregisterProtocolHandler", {
		apply(ctx) {
			ctx.return(undefined);
		},
	});
}
