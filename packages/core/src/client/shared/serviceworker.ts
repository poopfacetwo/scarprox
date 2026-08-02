// Prevent Service Worker scope escapes.
//
// A proxied page runs on the proxy origin, so a registration it makes would
// live on the proxy origin too — and its scope would cover every other site
// served by the proxy, letting the page intercept (or break) all of them.
// The blunt fix is to delete `navigator.serviceWorker` entirely, but that is
// easily fingerprinted and crashes sites that use it without feature
// detection. Instead we install a container-shaped stub: feature detection
// passes, listeners can be attached harmlessly, and every registration
// attempt is rejected.

import { iswindow } from "@client/entry";
import { ScramjetClient } from "@client/index";
import {
	Object_defineProperty,
	Promise_race,
	Promise_reject,
	Promise_resolve,
} from "@/shared/snapshot";

export default function (client: ScramjetClient, self: any) {
	if (!iswindow) return;

	const noop = () => {};
	const rejection = Promise_reject(
		new DOMException(
			"Service worker registration is blocked by the proxy origin",
			"SecurityError"
		)
	);
	// never settles: `await navigator.serviceWorker.ready` would reject (noisy)
	// or resolve (falsely implying control), so it hangs instead — sites that
	// await it simply skip their "controlled" code path
	const ready = Promise_race([{ then() {} }]);

	const stub = {
		controller: null,
		ready,
		register: () => rejection,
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
