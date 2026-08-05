// Service Worker containment.
//
// A proxied page runs on the proxy origin, so a real registration it makes
// would live on the proxy origin too — and its scope would cover every other
// site served by the proxy, letting the page intercept (or break) all of
// them. This module is the single home for `navigator.serviceWorker`:
//
//  1. Preferred: `installVirtualServiceWorker` (virtual-sw.ts) swaps in a
//     virtual container that boots the site's sw.js inside a sandboxed Web
//     Worker and emulates the install/fetch/cache contract per-frame.
//  2. Fallback: a container-shaped deny stub — feature detection passes,
//     listeners can be attached harmlessly, and every registration attempt
//     resolves with a fake, inert registration (no active worker, so nothing
//     the page registers can ever control the page).
//
// `register()` deliberately RESOLVES instead of rejecting in the fallback:
// sites that forget the `.catch()` would otherwise throw an uncaught
// "SecurityError" promise rejection on every page load (visible in the
// console and to any error listener the site installs), which is itself a
// bot-detection signal.

import { iswindow } from "@client/entry";
import { ScramjetClient } from "@client/index";
import { installVirtualServiceWorker } from "@/client/virtual-sw";
import {
	Object_defineProperty,
	Promise_race,
	Promise_resolve,
} from "@/shared/snapshot";

export default function (client: ScramjetClient, self: any) {
	if (!iswindow) return;

	// Prefer the virtual service worker emulation: it keeps `register()`
	// working on PWA-heavy sites while sandboxing the worker in a disposable
	// Web Worker, so a registration can never escape into the proxy origin's
	// real service worker scope. If the emulation can't be installed we fall
	// back to the inert deny-stub below.
	try {
		installVirtualServiceWorker(client, self);
		return;
	} catch {
		// non-window globals or locked-down prototypes; fall through to the
		// deny-stub, which is the same behavior sites see without SW support
	}

	const noop = () => {};

	// never settles: `await navigator.serviceWorker.ready` would reject (noisy)
	// or resolve (falsely implying control), so it hangs instead — sites that
	// await it simply skip their "controlled" code path
	const ready = Promise_race([{ then() {} }]);

	const fakeRegistration = {
		active: null,
		installing: null,
		waiting: null,
		scope: String(self.location.origin),
		update: () => Promise_resolve(fakeRegistration),
		unregister: () => Promise_resolve(true),
		addEventListener: noop,
		removeEventListener: noop,
		dispatchEvent: noop,
	};

	const stub = {
		controller: null,
		ready,
		register: () => Promise_resolve(fakeRegistration),
		getRegistration: () => Promise_resolve(null),
		getRegistrations: () => Promise_resolve([]),
		startMessages: noop,
		addEventListener: noop,
		removeEventListener: noop,
		dispatchEvent: noop,
		oncontrollerchange: null,
		oncontrollererror: null,
		onmessage: null,
		onmessageerror: null,
	};

	try {
		Object_defineProperty(self.Navigator?.prototype ?? self.navigator, "serviceWorker", {
			configurable: true,
			enumerable: true,
			writable: true,
			value: stub,
		});
	} catch {
		// non-window globals or locked-down prototypes; the property simply
		// stays absent, which is the same behavior sites see without SW support
	}
}
