// media.ts — Real-Time Media Deepfakes (app side).
//
// The proxied frames run the page hook from core (client/dom/media.ts): when
// the `mediaDeepfake` flag is on, `navigator.mediaDevices.getUserMedia`
// returns streams whose tracks are routed through an Insertable Streams
// pipeline, and the active transform is whatever preset the embedding app
// last pushed over the `$scramjet$media$filter` channel.
//
// This module owns that channel on the app side: it pushes the current
// settings (preset + audio gain) to every proxied iframe immediately, and
// again on a short interval so a frame that boots *after* the selection was
// made still picks up the current preset — the hook applies the preset
// per-frame, so already-captured feeds switch live with no re-request.

import { MEDIA_FILTER_CHANNEL } from "@mercuryworkshop/scramjet";
import { mediaSettingsStore } from "./store";

/** Push current media transform settings to every proxied iframe. */
export function broadcastMediaSettings(): void {
	const msg = {
		preset: mediaSettingsStore.preset,
		audioGain: mediaSettingsStore.audioGain,
	};
	for (const frame of Array.from(document.querySelectorAll("iframe"))) {
		try {
			frame.contentWindow?.postMessage(
				{ [MEDIA_FILTER_CHANNEL]: msg },
				"*"
			);
		} catch {}
	}
}

/**
 * Start the media pipeline bridge. Pushes the current settings immediately
 * and keeps every proxied frame in sync on a short interval.
 */
export function setupMedia(): void {
	broadcastMediaSettings();
	window.setInterval(broadcastMediaSettings, 5000);
}