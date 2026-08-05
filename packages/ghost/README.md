# Flopy Ghost — Proxy Debug Companion

A Chrome extension (Manifest V3) that turns Flopy's mangled, proxy-rewritten
pages back into something a developer can actually debug.

## What it gives you

1. **Split-screen DOM view** (DevTools → Ghost panel)
   - **Left:** the Rewritten DOM — exactly what the browser renders.
   - **Right:** the Original DOM — the same tree with every URL-bearing
     attribute (`href`, `src`, `srcset`, `action`, …) translated back to the
     real site URL, i.e. what the site believes it is serving.
   - Auto-refreshes every 2s while the panel is open (toggleable).

2. **Network translation**
   - Every proxied request (`/~/sj/<controller>/<frame>/https%3A…`) is
     captured by the background service worker and shown in the panel as its
     clean, readable URL (with `sj$…` proxy metadata params stripped).
   - The popup and the panel's input box translate any pasted proxied URL.

## How it works

- `content.js` runs in every frame and drops a
  `data-scramjet-ghost="1"` marker on the document element.
- The Flopy runtime hook `ghost.ts` (part of `packages/core`) sees the
  marker and installs its `window.__scramjetDebug` bridge inside the proxied
  page (it can also be force-enabled with the `debugGhost` flag).
- The bridge publishes readiness + the real URL as DOM attributes, and
  answers `scramjet-ghost-query` DOM events with serialized DOM snapshots —
  so the extension never needs direct access to page-world globals.

## Install (unpacked)

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. **Load unpacked** → select this `packages/ghost` directory
4. Open DevTools on a Flopy tab → the **Ghost** panel appears

## Requirements

- Flopy served on the same origin you browse from (the `/~/sj/` prefix).
- The bridge auto-enables when the extension is loaded; no flag changes
  needed. Browsers without WebGPU/WebCodecs still get full DOM + URL
  translation.
