import { ScramjetClient } from "@client/index";

// Stable per-frame identifier used to isolate client-side storage
// (localStorage, sessionStorage, IndexedDB, OPFS).
//
// inject.ts stamps every frame with a random `window.name` (see
// createFrameId) that the browser preserves across navigations *within* that
// frame. Namespacing storage by it means two frames on the same site get
// separate data stores, which breaks the storage-based correlation
// techniques ad networks use across iframes (and prevents one proxied frame
// from reading another's persisted data). In worker scopes (no window) we
// fall back to the page origin.
export function frameNamespace(client: ScramjetClient): string {
	const name = client.descriptors.get("window.name", client.global);
	if (typeof name === "string" && name.length > 0) return name;
	return client.url.origin;
}
