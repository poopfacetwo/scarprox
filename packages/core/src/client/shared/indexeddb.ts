import { ScramjetClient } from "@client/index";
import { String } from "@/shared/snapshot";
import { frameNamespace } from "@/shared/framenamespace";

export default function (client: ScramjetClient) {
	client.Proxy("IDBFactory.prototype.open", {
		apply(ctx) {
			// origin + frame id: databases of the same site are split per
			// frame so cross-frame reads/correlation are impossible.
			ctx.args[0] = `${client.url.origin}@${frameNamespace(client)}@${ctx.args[0]}`;
		},
	});

	client.Trap("IDBDatabase.prototype.name", {
		get(ctx) {
			const name = String(ctx.get());

			// strip "<origin>@<frame>@" back to the original database name
			const first = name.indexOf("@");
			if (first === -1) return name;
			const second = name.indexOf("@", first + 1);
			if (second === -1) return name;

			return name.substring(second + 1);
		},
	});
}
