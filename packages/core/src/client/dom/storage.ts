import { ScramjetClient } from "@client/index";
import { Object_keys, Reflect_get, Reflect_ownKeys } from "@/shared/snapshot";
import { frameNamespace } from "@/shared/framenamespace";

export default function (client: ScramjetClient, self: Self) {
	// host + frame id: frames of the same site get separate stores, so one
	// proxied frame can't read or correlate with another's persisted data
	const prefix = client.url.host + "@" + frameNamespace(client) + "@";

	const handler: ProxyHandler<Storage> = {
		get(target, prop) {
			switch (prop) {
				case "getItem":
					return (key: string) => {
						return target.getItem(prefix + key);
					};

				case "setItem":
					return (key: string, value: string) => {
						return target.setItem(prefix + key, value);
					};

				case "removeItem":
					return (key: string) => {
						return target.removeItem(prefix + key);
					};

				case "clear":
					return () => {
						for (const key in Object_keys(target)) {
							if (key.startsWith(prefix)) {
								target.removeItem(key);
							}
						}
					};

				case "key":
					return (index: number) => {
						const keys = Object_keys(target).filter((key) =>
							key.startsWith(prefix)
						);

						return target.getItem(keys[index]);
					};

				case "length":
					return Object_keys(target).filter((key) =>
						key.startsWith(prefix)
					).length;

				default:
					if (prop in Object.prototype || typeof prop === "symbol") {
						return Reflect_get(target, prop);
					}

					return target.getItem(prefix + (prop as string));
			}
		},

		set(target, prop, value) {
			target.setItem(prefix + (prop as string), value);

			return true;
		},

		has(target, prop) {
			return target.getItem(prefix + (prop as string)) !== null;
		},

		ownKeys(target) {
			return Reflect_ownKeys(target)
				.filter((f) => typeof f === "string" && f.startsWith(prefix))
				.map((f) =>
					typeof f === "string" ? f.substring(prefix.length) : f
				);
		},

		getOwnPropertyDescriptor(target, property) {
			// TODO: probably not right
			if (target.getItem(prefix + (property as string)) === null) {
				return undefined;
			}

			return {
				value: target.getItem(prefix + (property as string)),
				enumerable: true,
				configurable: true,
				writable: true,
			};
		},

		defineProperty(target, property, attributes) {
			target.setItem(prefix + (property as string), attributes.value);

			return true;
		},
	};

	const localStorageProxy = new Proxy(self.localStorage, handler);
	const sessionStorageProxy = new Proxy(self.sessionStorage, handler);

	try {
		delete self.localStorage;
		self.localStorage = localStorageProxy;
	} catch {
		// localStorage isn't deletable in this browser config, can't replace it
	}

	try {
		delete self.sessionStorage;
		self.sessionStorage = sessionStorageProxy;
	} catch {
		// sessionStorage isn't deletable in this browser config, can't replace it
	}
}
