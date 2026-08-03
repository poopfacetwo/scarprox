# What this project does

**Flopy** is the dev environment for **Scramjet**, a client-side web proxy. "Client-side" is the key: the browser itself does the proxying — there's no middleware server rewriting requests. The browser's own Service Worker + a JS controller run the proxy.

## What happens when you type `duckduckgo.com`

```
[your browser]
   │ 1. demo page (localhost:4141) registers a Service Worker,
   │    creates a Controller, and an <iframe> (a "Frame")
   ▼
   │ 2. the iframe navigates to a fake URL:
   │    http://localhost:4141/~/sj/<controllerId>/<frameId>/https%3A%2F%2Fduckduckgo.com%2F
   │    (the real site is hidden inside the URL of *your own origin*)
   ▼
[Service Worker]  ← intercepts EVERY request for /~/sj/...
   │ 3. asks the Controller over a MessageChannel ("RPC")
   ▼
[Controller]  ← rewrites/processes the request, then
   │ 4. hands it to the transport: libcurl or epoxy
   ▼
[Wisp server on :4142]  ← a WebSocket tunnel to the real internet
   │ 5. opens a real TCP stream to duckduckgo.com:443
   ▼
[duckduckgo.com]
   └── response comes back the same way, is REWRITTEN, and rendered in the iframe
```

## Is it changing anything? Yes — that's the entire point

It's **not a tunnel**, it's a **rewriting proxy**. It mutates everything in flight:

- **URLs** — every link/script/image URL in HTML, CSS, and JS is rewritten into the `/~sj/<ids>/<encoded>` prefix form, so the site "thinks" it lives on your origin. That's why the iframe URL bar shows that garbage URL.
- **HTML responses** — the rewriter injects scripts into every page: `scramjet.js` (the client), a virtual `scramjet.wasm.js`, `controller.inject.js`, and a loader. That's what you saw in the frame's DOM: a head with only injected scripts.
- **Browser APIs** — once injected, the client hooks `window.open`, history, cookies, WebSockets, and (with our changes) WebRTC and hardware info.
- **Cookies** — persisted in IndexedDB on the controller side, synced to the SW.

So yes — every single page you visit gets modified: scripts injected, URLs rewritten, JS APIs monkey-patched.

## What our session changed (what you should observe now)

- **Before the last round of fixes:** your browser was stuck running the original pre-fix Service Worker (the `sw.js` wrapper never changed, so the browser never reinstalled it), so `/~/sj/...` requests fell through to Vite, which served the demo's own `index.html` into the iframe — the demo embedding itself, forever. That was the "it's just putting itself" loop.
- **After:** the SW wrapper is version-stamped per dev-server boot, the controller re-registers with the live SW on revive/update, and the demo refuses to run inside a proxied frame. Verified in a real headless Chromium: the SW intercepts, `example.com` shows "Example Domain", and `duckduckgo.com` renders its real homepage ("DuckDuckGo - Protection. Privacy. Peace of mind.").

So: the project changes every proxied page (that's its job), and our session's changes are the ones that made it actually work in your browser.
