// Prevent Service Worker scope escapes.
//
// A proxied page runs on the proxy origin, so a registration it makes would
// live on the proxy origin too — and its scope would cover every other site
// served by the proxy, letting the page intercept (or break) all of them.
// The blunt fix is to delete `navigator.serviceWorker` entirely, but that is
// easily fingerprinted and crashes sites that use it without feature
// detection. Instead we install a container-shaped stub: feature detection
// passes, listeners can be attached harmlessly, and every registration
// attempt resolves with a fake, inert registration (it has no active worker,
// so nothing the page registers can ever control the page).
//
// `register()` deliberately RESOLVES instead of rejecting: sites that forget
// the `.catch()` would otherwise throw an uncaught "SecurityError" promise
// rejection on every page load (visible in the console and to any error
// listener the site installs), which is itself a bot-detection signal.

import { iswindow } from "@client/entry";
import { ScramjetClient } from "@client/index";
import {
	Object_defineProperty,
	Promise_race,
	Promise_resolve,
} from "@/shared/snapshot";

export default function (client: ScramjetClient, self: any) {
	if (!iswindow) return;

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
