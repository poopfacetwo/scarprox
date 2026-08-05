[![CI](https://github.com/Flopyplush/Flopy/actions/workflows/main.yml/badge.svg)](https://github.com/Flopyplush/Flopy/actions/workflows/main.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-22%2B-339933)](https://nodejs.org)
[![Rust](https://img.shields.io/badge/Rust-nightly-000000)](https://www.rust-lang.org)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/Flopyplush/Flopy/pulls)

# Flopy

> **Flopy** is a JavaScript-rewriting web proxy that runs any site inside a sandboxed iframe on your own origin. Instead of naively prefixing URLs (which breaks most modern sites), Flopy deeply parses and transforms the HTML, JavaScript, CSS, and WebAssembly of every page in real time while it streams through the proxy. Every network request flows through an encrypted Wisp WebSocket tunnel and is rewritten, cached, hardened against leaks, and protected from breakout attempts before it ever reaches your screen. Beyond the rewrite pipeline it ships a self-healing transport selector (`auto`), deterministic per-session fingerprint spoofing across Canvas/WebGL/**WebGPU/WebCodecs**, behavioral-biometrics and micro-timing defenses, a server-side **TLS-impersonation engine** (JA3/JA4) with an HTTP/3 & WebTransport readiness surface, zero-knowledge **Persona workspaces** (encrypted at rest, syncable to any dumb key-value store), and a **Ghost** debug companion (in-page inspector + Chrome extension) for seeing what the proxy actually rewrites.

---

## Table of Contents

1. [Why this is hard](#why-this-is-hard)
2. [What really happens behind the scenes](#what-really-happens-behind-the-scenes)
3. [Deep-dive: what happens when you search something](#deep-dive-what-happens-when-you-search-something)
4. [Tested sites](#tested-sites)
5. [Features](#features)
6. [Quick start](#quick-start)
7. [Architecture](#architecture)
8. [Architecture in depth](#architecture-in-depth)
9. [Monorepo layout](#monorepo-layout)
10. [Tests](#tests)
11. [Contributing](#contributing)
12. [License](#license)

---

## Why this is hard

Web proxying at this scale has to be, simultaneously:

- A **browser** — it runs arbitrary, untrusted pages exactly as the site expects.
- A **rewriter** — it must transform every construct sites use to reference their own origin, from `fetch()` calls inside minified JS to `blob:` URLs embedded in worker scripts.
- A **privacy boundary** — it must not leak the user's real IP, identity, cookies, or device fingerprint.
- A **reliable network client** — tunnels drop, servers hang, and pages fire hundreds of parallel requests. One misbehaving request should never deadlock the entire tab.

The core difficulty is that **rewriting is not string replacement**. You can't just run a regex over a JavaScript bundle and call it done. Modern JS is an AST (Abstract Syntax Tree) with computed properties, dynamic imports, destructuring, template literals, and eval. A naive regex will either miss references (breaking the page silently) or corrupt code that wasn't actually a URL (breaking the page loudly). The same applies to HTML attributes, CSS `url()` calls, WebAssembly imports, and Web Worker scripts.

The design choices Flopy makes to solve these problems:

1. **Rust-based rewriter compiled to WASM** — rather than a JS-based AST walker (which would run on the main thread and be slow), Flopy uses a custom Rust rewriter that parses JavaScript into a real AST, rewrites every URL-bearing expression, and emits the result as well-formed code with source maps. Instances are pooled (up to 16) so the overhead of instantiation is amortized.

2. **Incremental streaming HTML rewriting** — HTML documents are rewritten as they arrive over the network. Only the currently-open tag is held back in memory; fully-closed elements are flushed to the browser immediately. This keeps Time-To-First-Byte (TTFB) low even on multi-megabyte server-rendered pages.

3. **Double-layer catching of URLs** — URLs are rewritten at fetch time (in the streaming HTML rewriter, the JS rewriter, the CSS rewriter, and the WASM rewriter), and then *again* at runtime via ~40 DOM and global hooks installed inside the sandboxed page. If a site dynamically creates a new `<script src>`, a `new Worker(url)`, or calls `element.setAttribute("src", url)` after load, the runtime hooks catch it.

4. **Strict sandbox isolation** — the proxied page runs inside an `<iframe>` on your origin, not on the destination site's origin. Frame-busting is neutralized (no access to `top`/`parent`), service workers can't be registered, cookies are namespaced, storage is isolated, and WebRTC is scrubbed so local IPs can never leak.

5. **Self-healing transport layer** — the HTTP/WebSocket transport is health-checked at startup and periodically thereafter. If it dies, requests are retried against a replacement transport. Failed requests get synthetic error responses instead of dead tabs.

6. **Two-level caching** — static assets (images, fonts, media) from the same site accessed in different tabs are served from an in-memory cache, backed by persistent Cache API storage that survives service worker restarts. Each cached entry is scoped to a specific cookie context (controller id), so one site's cached assets never leak into another.

7. **Cookie synchronization with ACKs and retries** — every cookie operation is given a monotonic sequence number, broadcast to all relevant clients, and acknowledged. If a client doesn't ACK within 1.5 seconds, the service worker retries with exponential backoff up to 4 times. Navigation responses embed the full cookie jar snapshot directly so a freshly-loading page never waits.

---

## What really happens behind the scenes

This section explains the complete request/response pipeline from the moment you type a URL or search query until the iframe renders the page.

### 1. The Demo App — Your Browser UI

The demo app (`packages/demo`) is a Vite-based web application that serves as the browser chrome. It has:

- **An omnibox** — when you type a search term or URL, it resolves to a real URL. If you type `example.com`, it becomes `https://example.com`. If you type `hello world`, it becomes `https://www.google.com/search?q=hello+world`.
- **Tab management** — each tab owns a hidden `<iframe>` element (`BrowserView.tsx:137`). The iframe's `src` is set to the proxy-prefixed URL.
- **A controller instance** — created once per page load (`packages/demo/src/index.tsx`), it manages the service worker, transport, and cookie persistence.

When you hit Enter in the omnibox, the flow is:

1. The URL is resolved (e.g., `https://www.google.com/search?q=hello+world`).
2. The demo calls `frame.go(url)` (`controller/index.ts:986`), which calls `rewriteUrl()` to prefix the URL.
3. The prefixed URL looks like: `https://your-proxy-host/~sj/<controllerId>/<frameId>/https%3A%2F%2Fwww.google.com%2Fsearch%3Fq%3Dhello%2Bworld`
4. This prefixed URL is set as the `src` of the iframe element.

### 2. The Service Worker — The Traffic Cop

The service worker (`packages/controller/src/sw.ts`) is registered on the proxy origin and intercepts every request whose URL starts with the proxy prefix (`/~sj/`). It is the single entry point for all network traffic — nothing bypasses it.

For every intercepted request, the service worker can take one of three paths (fastest first):

**Path A: Blocklist (no network at all)**
```typescript
if (isBlocked(url)) {
    swStats.blocked++;
    return blockedResponse(request);
}
```
If the URL matches an ad/tracker pattern (e.g., `doubleclick.net`, `googletagmanager.com`), the SW returns a synthetic response without opening any connection. Documents get a small HTML placeholder page; scripts/images get an empty 200 response.

**Path B: Asset Cache (no controller round-trip)**
```typescript
const cached = await tryServeAssetFromCache(request, canonicalKey, tab.prefix);
if (cached) return cached;
```
If the request is for a GET `image`, `font`, or `media` resource, and a fresh cached copy exists (within `Cache-Control: max-age`), the SW serves it directly from a two-level cache (in-memory `Map` + persistent `Cache API`). This skips the controller iframe entirely — zero latency.

**Path C: Controller RPC (the full proxy pipeline)**
```typescript
await tab.acquireSlot(isNavigation); // backpressure gate
tab.inFlight++;
const response = await withTimeout(
    tab.rpc.call("request", { rawUrl, method, body, ... }, transferables),
    30000 // hard 30s timeout
);
```
Everything else — HTML documents, JavaScript, CSS, API calls — is forwarded to the hidden controller iframe via a typed `MessageChannel` RPC. The SW wraps this in:

- **Backpressure**: in-flight requests are capped at 12–30 per tab (memory-dependent). Non-navigation requests queue in FIFO order. Navigation requests always bypass the gate.
- **Circuit breaker**: after 5 consecutive failures, the tab's circuit opens for 15 seconds — requests fail fast instead of piling onto a dead controller.
- **Timeout**: every RPC call has a hard 30-second deadline. On timeout, the SW synthesizes a 504 error page with a retry button.

### 3. The Controller — The Fetch Pipeline

The controller (`packages/controller/src/index.ts`) is a hidden iframe that runs on the proxy origin. It owns the actual network fetch pipeline. When the SW sends it a request via RPC:

1. **URL parsing** (`packages/core/src/fetch/parse.ts`) — the prefix is stripped off, and the original URL is decoded. Query parameters that carry proxy metadata (like `?sj$io=...`, `?sj$samesite=1`) are extracted into a `ScramjetFetchParsed` object.

2. **Header rewriting** (`packages/core/src/fetch/headers.ts`) — request headers are rebuilt: `Sec-Fetch-*` metadata is recomputed for the proxied context, `Referer` is rebuilt from tracked history, cookies are attached from the cookie jar, and browser-only headers are scrubbed.

3. **Network fetch through the transport** — the actual HTTP request goes through a WASM-based transport (libcurl or epoxy) over a Wisp WebSocket tunnel to the destination server. The browser's own networking stack never touches the destination origin — all traffic terminates at the Wisp server on the proxy origin and is forwarded through the tunnel.

4. **Cookie intake** — any `Set-Cookie` headers in the raw response are fed to the cookie jar *before* header rewriting, so the proxy's own header transformations can't corrupt them.

5. **Response header rewriting** — security-sensitive headers that would break proxying are deleted (`SEC_HEADERS` in the code: `Cross-Origin-Embedder-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Expect-CT`, `Feature-Policy`, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, etc.). URL-bearing headers like `Location` (for redirects) are rewritten to point through the proxy prefix.

6. **CSP emulation** (`packages/core/src/shared/rewriters/csp.ts`) — instead of deleting the site's `Content-Security-Policy` (which would break the page's security model), Flopy *relaxes* it. It drops directives that fundamentally conflict with proxying (`sandbox`, `trusted-types`, `require-trusted-types-for`, `require-sri-for`), rewrites `frame-ancestors` to only allow the proxy origin, and injects the runtime sources the proxy needs: `'unsafe-inline' 'unsafe-eval' blob: data: <proxy-origin>` into `script-src`, `<proxy-origin>` into `connect-src`/`frame-src`/`child-src`, `blob:`/`data:` into `img-src`/`media-src`/`font-src`/`worker-src`.

7. **Body rewriting** (`packages/core/src/fetch/body.ts`) — this is where the heavy lifting happens, and it's done **by MIME type**:

   - **HTML (documents & iframes)**: If the response is an HTML document and the body is a `ReadableStream`, it goes through `rewriteHtmlStream()` — a character-streaming SAX parser that rewrites only the currently-open tag and flushes completed content immediately. If it's a buffered response (from `document.write()`), it goes through `rewriteHtml()` which parses the full DOM, rewrites all URL-bearing attributes (via `htmlRules`), rewrites inline scripts through the JS rewriter, rewrites inline `<style>` blocks through the CSS rewriter, handles `<meta http-equiv="refresh">` redirects, processes `<script type="importmap">` blocks, and injects the Scramjet bootstrap scripts into `<head>`.

   - **JavaScript (scripts)**: Goes through the Rust/WASM JS rewriter (`packages/core/src/shared/rewriters/js.ts`). The rewriter parses the JS into an AST and rewrites:
     - Member access chains (`window.location.href` → `window.$scramjet$location.href`)
     - Computed properties (`window["loc" + "ation"]` → wrapped via trampolines)
     - `import` statements (`import "./data.js"` → `import "./proxied/data.js"`)
     - Function call arguments (`fetch("/api")` → `fetch("/.proxy//api")`)
     - Destructuring assignments
     - `new Worker(url)` calls
     - `eval()` calls
     - Template literal expressions
     - `javascript:` URLs (the JS inside them gets rewritten)
   
   Source maps are generated alongside and pushed to the client for devtools introspection.

   - **CSS (stylesheets & inline styles)**: The CSS rewriter (`packages/core/src/shared/rewriters/css.ts`) rewrites `url(...)` references, `@import` statements, and `src` properties inside `@font-face` blocks.

   - **WebAssembly**: Gets rewritten for worker encapsulation — worker imports and exports are namespaced so they don't collide with the proxy's own module graph.

   - **Web Workers**: `importScripts()` calls inside workers are rewritten, and the worker's script URL is prefixed. Workers get their own ScramjetClient instance injected so all the same hooks (storage isolation, cookie proxying, etc.) apply inside the worker context.

   - **Everything else**: Streams through untouched, with an 8MB cap on buffered rewrites so huge non-rewritten payloads never balloon memory.

### 4. The Injected Runtime Client — Keeping Everything Consistent After Load

The most critical piece: **the HTML rewriter injects three scripts into the `<head>` of every document** before it reaches the browser:

```html
<script src="/scramjet/scramjet.js"></script>           <!-- core library -->
<script src="/~sj/.../scramjet.wasm.js"></script>          <!-- virtual WASM path -->
<script src="/controller/controller.inject.js"></script>   <!-- inject script -->
```

These scripts bootstrap a `ScramjetClient` instance inside the iframe. The ScramjetClient is the runtime guardian — it installs ~40 hooks that patch the page's globals and DOM APIs:

#### Realm Isolation / Anti-Escape Hooks

- **`wrap.ts`** — The core wrapper. Intercepts all `location` property access on `window` and `document`. When the page reads `window.location.href`, it gets back the unrewritten real URL (`https://www.google.com/search?q=hello`). When the page sets `window.location.href = "https://example.com"`, the hook intercepts the assignment and rewrites it to the proxy-prefixed URL before navigating. This makes the page believe it's running on its real origin while it actually runs on the proxy origin.

- **`serviceworker.ts`** — Installs a `navigator.serviceWorker` stub. `controller` is `null`, `register()` rejects with a `SecurityError`, `getRegistration()` resolves to `null`, and `ready` never settles. This prevents the proxied site from registering its own service worker that could intercept requests across all tabs on the proxy origin.

- **`realm.ts`** — Strips origin metadata from `Object.prototype.toString` calls so the page can't detect it's running in a proxied context.

- **`import.ts`** — Wires `import`, `import()`, and `dynamic import()` expressions to the rewriter's `$scramjet$import` trampoline so ES modules resolve through the proxy.

- **`postmessage.ts`** — Wraps `window.postMessage` so that messages sent to/from the parent frame (the demo app) don't leak cross-origin data.

- **`eval.ts`** — Intercepts `eval()`, `Function()`, and indirect `eval` calls so any code generated dynamically is also run through the JS rewriter.

- **`function.ts`** — Intercepts `new Function(...)` constructor calls, which sites use for dynamic code generation.

#### DOM Fidelity Hooks

- **`attr.ts`** — Traps `NamedNodeMap` (the `attributes` property) and `Attr.prototype.value` so that `setAttribute("src", url)` and `getAttribute("src")` go through the proxy's URL rewriting at the DOM API level, not just at parse time. This catches URLs set dynamically after page load.

- **`element.ts`** — Hooks script element creation to detect module vs classic scripts, tracks foreign context (`svg`/`math` elements so attribute names don't get mangled), and intercepts attribute setting on newly-created elements.

- **`document.ts`** — Rewrites `document.write()`, `document.open()`, `document.close()`, and `document.parseHTMLUnsafe()`. Each call's HTML content is run through the `IncrementalHtmlRewriter` which parses it, rewrites URLs, rewrites inline scripts/styles, injects bootstrap scripts, and returns the rewritten HTML back to the document. `document.domain` is trapped to return the real site's hostname. `document.referrer` is rebuilt from tracked navigation history.

- **`mutation.ts`** — A `MutationObserver` that watches the entire DOM subtree for dynamically-inserted nodes. When new elements with URL-bearing attributes (`src`, `href`, `srcset`, `action`, etc.) appear, they're scanned and any unrewritten URLs are rewritten in place. Has a 200-element-per-flush budget to avoid jank on pages with heavy DOM churn (like React apps). This is the final safety net — it catches anything that slipped through the API traps.

- **`fragments.ts`** — Hooks `createContextualFragment` so HTML fragments parsed via `Range.createContextualFragment()` get their URLs rewritten.

- **`css.ts`** — Hooks `insertRule`, `CSSStyleSheet`, and `CSSRule` modification APIs so dynamically-injected CSS rules get their `url()` references rewritten.

- **`fontface.ts`** — Hooks the `FontFace` constructor so font URLs are proxied.

- **`history.ts`, `location.ts`** — The entire `history.pushState()` / `history.replaceState()` / `history.back()` / `history.forward()` API is proxied through the prefix. `window.location` getters return unrewritten URLs, setters push through the rewriter. This is how client-side routing (like React Router) works transparently under the proxy.

- **`open.ts`** — `window.open(url, ...)` is intercepted so popups open through the proxy prefix and inherit the same session/cookies.

- **`beacon.ts`** — `navigator.sendBeacon()` URLs are rewritten.

- **`protocol.ts`** — Custom protocol handlers (`webcal:`, `mailto:`, etc.) are left alone so they can trigger native app handlers.

#### Privacy & Anti-Fingerprinting Hooks

- **`webrtc.ts`** — When `blockWebRTC` is enabled, it wraps `RTCPeerConnection` to strip local-IP-leaking ICE candidates. Host candidates (which contain your real LAN IP) are replaced with dummy `0.0.0.0` candidates. `localDescription` / `pendingLocalDescription` getters return SDP with those lines scrubbed.

- **`hardware.ts`** — When `spoofHardware` is enabled, `navigator.hardwareConcurrency` returns 8 and `navigator.deviceMemory` returns 8, regardless of the actual device.

- **`fingerprint.ts`** — When `spoofFingerprint` is enabled, a comprehensive fingerprint randomization layer activates:
  - **Canvas**: `getImageData()` pixels get deterministic per-session noise (seeded by `mulberry32(frameId + pageUrl)`); `toDataURL()` output gets a per-session hash appended. Each page sees stable but fake canvas fingerprints.
  - **WebGL**: `getParameter()` returns generic vendor/renderer strings (`"WebKit"` for `UNMASKED_VENDOR_WEBGL`, a random entry from a list of plausible GPU strings for `UNMASKED_RENDERER_WEBGL`). `readPixels()` gets the same noise treatment as canvas.
  - **AudioContext**: `sampleRate` is nudged by a tiny per-session offset (±2Hz).
  - **Timezone**: `getTimezoneOffset()` is shifted to a fixed per-session target zone, and `Intl.DateTimeFormat.resolvedOptions().timeZone` reports the matching IANA zone name. So the page sees e.g. "Europe/Berlin" instead of the user's real timezone.
  - **Screen**: Screen dimensions that don't match a common resolution set (1024×600, 1366×768, 1920×1080, etc.) are reported as 1920×1080.

  All noise is **deterministic per session** (seeded from frame id + page URL) so it's stable across reloads within a session but different across sessions and across devices — meaning the fingerprint is useless for tracking but doesn't break sites that rely on consistent values.

- **`antiantidebugger.ts`** — `console.clear()` is a no-op, and `console.log` is write-protected to detect anti-debugging techniques.

- **`performance.ts`** — `performance.getEntries()` is filtered to hide proxy-prefixed URLs from the page's performance monitoring.

#### Storage & Cookie Isolation Hooks

- **`storage.ts`** — `localStorage` and `sessionStorage` are proxied through a per-frame key prefix (`<host>@<frameNamespace>@`). One proxied frame cannot read or correlate another frame's stored data, even if they're both on the same proxy origin.

- **`indexeddb.ts`** — IndexedDB database names are namespaced per frame via `frameNamespace()`, so each proxied site gets its own isolated IndexedDB.

- **`opfs.ts`** — The Origin Private File System (`showSaveFilePicker`, etc.) is namespaced per frame.

- **`caches.ts`** — The Cache API (`caches.open()`) is intercepted so it can't be used as a side channel to leak data across frames.

- **`cookie.ts`** — `document.cookie` getter/setter is wired to the controller's `CookieJar`. Reads return only the cookies valid for the current site's origin (respecting domain, path, secure, httpOnly, and SameSite). Writes call `sendSetCookie()` which persists to IndexedDB and broadcasts to the service worker for propagation to all other frames and tabs.

- **`blob.ts`, `worker.ts`** — Blob URL lifecycle (`URL.revokeObjectURL`) is tracked so blob: URLs created by the proxied page get properly proxied. The `Worker` constructor is patched via `encapsulateWorkers` so worker scripts are fetched through the proxy and the worker context gets its own ScramjetClient.

### 5. The Fetch Pipeline — End to End

When the controller's `request` RPC handler runs, here's the exact sequence:

```mermaid
sequenceDiagram
    participant U as User (Demo App)
    participant I as Iframe Element
    participant SW as Service Worker
    participant C as Controller (Hidden Iframe)
    participant T as WASM Transport (libcurl/epoxy)
    participant W as Wisp WebSocket Server
    participant S as Real Site (e.g. google.com)

    U->>I: Type "hello world" in omnibox
    Note over U,I: URL resolves to https://google.com/search?q=hello+world
    I->>I: src = rewriteUrl(url) = /~sj/{ctrlId}/{frameId}/{encoded}
    I->>SW: Browser loads the iframe, fetches the prefixed URL
    SW->>SW: shouldRoute()? Yes → route()
    SW->>SW: isBlocked? No. Circuit open? No. Cache hit? No.
    SW->>SW: acquireSlot(), inFlight++
    SW->>C: RPC: request { rawUrl, method, headers, body }
    C->>C: parseRequest() — decode prefix, extract metadata
    C->>C: rewriteRequestHeaders() — rebuild Sec-Fetch-*, Referer, cookies
    C->>T: transport.request(url, method, headers, body)
    T->>W: WebSocket tunnel: HTTP request over Wisp protocol
    Note over W,S: Encrypted tunnel — the Wisp server is the only thing that<br/>sees the real destination; your browser never connects to google.com directly
    W->>S: Forward request to https://google.com/search?q=hello+world
    S-->>W: HTTP 200, Content-Type: text/html, ~50KB of HTML
    W-->>T: Streamed response over WebSocket
    T-->>C: BareResponse with streaming body
    C->>C: handleCookies() — parse Set-Cookie, store in jar, persist to IndexedDB
    C->>C: rewriteResponseHeaders() — strip security headers, relax CSP, rewrite Location
    C->>C: rewriteBody() — HTML streaming rewrite
    Note over C: StreamingHtmlRewriter processes the 50KB HTML as it arrives<br/>Rewrites all URLs to proxy prefix<br/>Injects bootstrap scripts into <head><br/>Rewrites inline scripts through Rust/WASM rewriter<br/>Rewrites inline CSS url() refs
    C-->>SW: TransferResponse { body, status, headers }
    Note over SW: transferables moved without copy — the ReadableStream<br/>is transferred, not cloned, so memory is zero-copy
    SW->>I: Response returned to iframe
    Note over I: Browser parses rewritten HTML<br/>Downloads and executes injected bootstrap scripts<br/>ScramjetClient.hook() runs ~40 hooks on globals/DOM
    I->>S: Frame's own fetch requests (JS, CSS, images) hit SW again
    Note over SW: Each subresource request goes through the same pipeline<br/>SW → Controller RPC → Transport → Wisp → Real Site
    I-->>U: Page renders inside the iframe, fully proxied
```

---

## Deep-dive: what happens when you search something

Let's trace the **complete** lifecycle of a search query — "hello world" — typed into the omnibox, from keystroke to rendered results.

### Step 1: The user types and hits Enter

You type `hello world` into the omnibox. The `Omnibox` component (`BrowserView.tsx:206`) resolves this:

- No scheme, contains a space → it's a search query.
- URL becomes: `https://www.google.com/search?q=hello+world`
- `browserState.url` is set to this value.
- `frame.go(url)` is called (`controller/index.ts:986`).

### Step 2: URL rewriting

`frame.go(url)` calls `rewriteUrl(url, this.context, meta)`:

```typescript
// url.ts:116
export function rewriteUrl(url, context, meta) {
    // ... parse as URL, resolve against base
    const realUrl = new URL("https://www.google.com/search?q=hello+world");

    // ... encode the original URL for embedding in the proxy path
    const encoded = context.interface.codecEncode(realUrl.href);
    // = "https%3A%2F%2Fwww.google.com%2Fsearch%3Fq%3Dhello%2Bworld"

    // ... return the full prefixed path
    return context.prefix.href + encoded + paramstring + realHash;
}
```

The result is a URL on the **proxy origin**:
```
https://your-proxy-host/~sj/abc123def/frame456/https%3A%2F%2Fwww.google.com%2Fsearch%3Fq%3Dhello%2Bworld
```

This URL is set as `iframe.src`.

### Step 3: The iframe loads (navigation request)

The browser initiates a navigation of the iframe to the prefixed URL. The service worker intercepts it in `route()`:

```typescript
// sw.ts:948
export async function route(event: FetchEvent): Promise<Response> {
```

1. **Blocking check**: `isBlocked(url)` — `google.com` isn't on the blocklist, so we proceed.
2. **Circuit breaker check**: `tab.isCircuitOpen()` — fresh tab, circuit is closed.
3. **Asset cache check**: `tryServeAssetFromCache(request, canonicalKey, tab.prefix)` — this is a `document` destination, which is not cacheable (only image/font/media). Cache miss.
4. **Backpressure**: `tab.acquireSlot(isNavigation=true)` — navigation requests bypass the slot gate.
5. **inFlight++**, then the SW calls `tab.rpc.call("request", { rawUrl, ... })`.

### Step 4: The controller receives the RPC

The controller's `methods.request` handler runs:

```typescript
// controller/index.ts:333
request: async (data) => {
    const path = new URL(data.rawUrl).pathname;
    const frame = this.frames.find((f) => path.startsWith(f.prefix))!;
    const fetchresponse = await frame.fetchHandler.handleFetch({ ... });
```

The `frame` object was already created when the iframe was set up (`controller.createFrame(iframe, {...})`). It has a `ScramjetFetchHandler` bound to its prefix and the controller's cookie jar.

### Step 5: Inside ScramjetFetchHandler.doHandleFetch

This is the main orchestration function (`packages/core/src/fetch/fetch.ts:29`):

1. **Parse request** — `parseRequest()` decodes the prefixed URL back to `https://www.google.com/search?q=hello+world`, strips the proxy metadata query params, and computes the `URLMeta` (origin, base, referrer policy).

2. **Intercept hooks** — A `Tap` dispatcher runs any registered pre-fetch hooks (plugins can short-circuit here).

3. **Redirect detection** — If the request has extra params it shouldn't (like a malformed navigation URL), it may issue a 307 redirect back to a clean prefixed URL.

4. **Request header rewriting** — `rewriteRequestHeaders()` rebuilds the `Sec-Fetch-*` headers, `Referer`, and credentials. Cookies from the jar are attached for the google.com domain.

5. **Network fetch through transport** — `doNetworkFetch()` calls `handler.client.fetch(url, init)`, which sends the request through the libcurl or epoxy WASM transport over the Wisp WebSocket tunnel.

### Step 6: The network round-trip through Wisp

The transport (libcurl by default) opens a WebSocket connection to `/wisp/` on the proxy host. The Wisp protocol multiplexes HTTP requests over this WebSocket connection:

1. The transport sends the HTTP request (method, URL, headers, body) as binary frames inside the WebSocket.
2. The Wisp server on the proxy host receives this, opens a TCP/TLS connection to `google.com:443`, and forwards the HTTP request.
3. Google's servers receive the request as if it came from the proxy host — **your real IP, browser, and identity are never visible to Google**.
4. Google responds with HTTP 200 and ~50KB of HTML (the search results page).
5. The response streams back through the Wisp tunnel, through the WASM transport, to the controller.

### Step 7: Response processing in the controller

1. **Cookie intake** — `handleCookies()` parses any `Set-Cookie` headers. Google might set `SID=...`, `HSID=...`, `SIDCC=...`, etc. Each is stored in the `CookieJar`, persisted to IndexedDB, and scheduled for broadcast to all open pages via the SW.

2. **Response header rewriting** — `rewriteResponseHeaders()` does several things:
   - Deletes `Cross-Origin-*` headers, `HSTS`, `Feature-Policy`, `X-Frame-Options`, etc.
   - Relaxes CSP: Google's `script-src 'self' 'unsafe-inline' https://www.google.com` becomes `script-src 'unsafe-inline' 'unsafe-eval' blob: data: https://your-proxy-host 'self' https://www.google.com` so the injected bootstrap scripts can execute.
   - Rewrites `Content-Type` if needed (charset normalization for UTF-8).

3. **Body rewriting** — `rewriteBody()` is called. Since this is a `document` destination with `text/html` content type, it goes through `rewriteHtmlStream()`:

   The `StreamingHtmlRewriter`:
   - Parses the HTML as a SAX stream.
   - For each tag, checks all attributes against the `htmlRules` table (`packages/core/src/shared/htmlRules.ts`). For example:
     - `<a href="/search?q=test">` → `href` matches the `href` rule → rewritten to `/~sj/.../https%3A%2F%2Fwww.google.com%2Fsearch%3Fq%3Dtest`
     - `<script src="/js/search.js">` → `src` matches the `src` rule → rewritten to proxy-prefixed URL
     - `<img src="/images/logo.png">` → rewritten to proxy-prefixed URL
     - `<form action="/search">` → `action` rewritable → proxied URL
   - Inline `<script>` blocks are passed to the Rust/WASM JS rewriter, which parses the JavaScript, rewrites all URL references (e.g., `fetch("/client?query=1")` → `fetch("/~sj/.../https%3A%2F%2Fwww.google.com%2Fclient?query=1")`), and returns the rewritten code with a source map.
   - Inline `<style>` blocks have their `url()` references rewritten by the CSS rewriter.
   - When `</head>` is reached, the Scramjet bootstrap scripts (`<script src="/scramjet/scramjet.js">`, `<script src="...scramjet.wasm.js">`, `<script src="...controller.inject.js">`) are injected.

   The rewritten HTML is streamed back through a `ReadableStream` — the first bytes of the HTML body reach the service worker (and thus the iframe) while the response is still being parsed by the controller. No buffering.

### Step 8: Back to the service worker

The controller returns the response to the SW via the MessageChannel RPC. The SW reconstructs a `Response` object:

```typescript
const out = new Response(response.body, {
    status: 200,
    statusText: "OK",
    headers: response.headers,
});
```

The body is a `ReadableStream` that was **transferred** (not copied) — zero memory overhead for the body itself.

### Step 9: The iframe renders

The browser receives the rewritten HTML response. It parses it and:

1. **Bootstrap scripts execute**: The three injected `<script>` tags load in order:
   - `scramjet.js` — the core library exposing `ScramjetClient`, `CookieJar`, `setWasm`, etc.
   - `scramjet.wasm.js` — a virtual module that sets `self.WASM = '<base64-encoded-wasm-bytes>'`. This is the Rust rewriter compiled to WASM, served as a JS byte array so it doesn't need a separate fetch with the correct MIME type.
   - `controller.inject.js` — the runtime bootstrap (`packages/controller/src/inject.ts`). It calls `$scramjetController.load({ config, sjconfig, prefix, cookies, history, ... })` which creates a `ScramjetClient` and calls `client.hook()`.

2. **`client.hook()` runs**: This is the magic moment. The hook function (`packages/core/src/client/client.ts:522`) uses `import.meta.webpackContext(".")` to auto-discover all ~40 hook modules in the `./dom/` and `./shared/` directories. It filters them by realm (window vs worker vs shared), sorts by declared `order`, and runs each module's `default(client, self)` function.

   Each hook calls `client.Proxy("Global.functionName", handler)` or `client.Trap("object.property", descriptor)` — these install Proxy-based or PropertyDescriptor-based interceptors on the page's globals. For example:
   - `client.Trap("Document.prototype.domain", { get() { return client.url.hostname } })` — so when Google's JS reads `document.domain`, it gets `www.google.com` not the proxy's domain.
   - `client.Proxy("HTMLIFrameElement.prototype.contentWindow", { get(ctx) { ... } })` — `wrap.ts` intercepts this to neutralize cross-origin frame access.
   - `client.Trap("window.location", { get() { return locationProxy } })` — all location access goes through the unwrapping proxy.

3. **Google's own scripts load**: The browser parses subsequent `<script src="...">` tags. These URLs were rewritten to proxy-prefixed paths, so they hit the service worker → controller RPC → transport → Wisp → google.com again, and the same rewrite pipeline applies (JS is run through the Rust rewriter, etc.).

4. **The page behaves normally**: Google's JavaScript, CSS, and DOM manipulation all run as if the page is loaded on `www.google.com`. But under the hood:
   - `fetch("/search?q=ajax")` → intercepted by the `fetch` trap → rewritten URL → goes through the proxy.
   - `localStorage.setItem("theme", "dark")` → goes through the storage trap → data is namespaced by host + frame.
   - `new Worker("/worker.js")` → goes through the Worker trap → worker script is proxied + gets its own ScramjetClient.
   - `document.write("<script src=...>")` → goes through the document.ts trap → rewritten by IncrementalHtmlRewriter.
   - `element.setAttribute("src", "/img.png")` → goes through the attr.ts trap → URL is prefixed.

### Step 10: Subresource requests

Every script, stylesheet, image, font, or XHR/fetch that Google's page makes after load triggers **another full pass** through the service worker → controller → transport → Wisp pipeline. The service worker's two-level cache means that if Google requested `/images/logo.png` from multiple tabs, only the first tab hits the network — subsequent tabs get it from cache.

---

## Tested sites

> Statuses are provisional — run the demo and help us fill in the blanks! ✅ works · ⚠️ works with caveats · 🚧 broken / in progress

| Site | Status | Site | Status | Site | Status |
| ---- | ------ | ---- | ------ | ---- | ------ |
| **Google** | ✅ | **YouTube** | ✅ | **Wikipedia** | ✅ |
| **Reddit** | ⚠️ | **Discord** | ⚠️ | **GitHub** | ✅ |
| **X (Twitter)** | 🚧 | **Netflix** | 🚧 | **Twitch** | ⚠️ |
| **Instagram** | ⚠️ | **Facebook** | 🚧 | **TikTok** | 🚧 |

---

## Features

### Rewriting Capabilities

| Feature | Details |
| ------- | ------- |
| **Streaming HTML rewriting** | `StreamingHtmlRewriter` processes HTML as a character stream — only the currently-open tag is held back, so TTFB stays low on multi-MB server-rendered pages. Handles foreign content (SVG/MathML), raw-text elements, `srcset`, event attributes, declarative refresh, and CSP meta tags. |
| **Rust/WASM JavaScript rewriter** | Custom Rust rewriter (`packages/core/rewriter/`) compiled to WASM. Parses JS into an AST using the OXC (Oxy) parser, then rewrites: member access chains, computed properties (`obj["prop"]`), ES module imports/exports, function call arguments, destructuring patterns, dynamic `import()`, template literal expressions, `eval()`, `Function()` constructor, and `javascript:` URLs. Pooled instances (max 16) with per-instance memory. Source maps generated and returned alongside rewritten code. |
| **CSS rewriter** | Rewrites `url()` references, `@import` statements, and `src` properties inside `@font-face` blocks. Handles both external stylesheets and inline `<style>` blocks. Includes an unrewrite path for the reverse direction. |
| **WASM rewriter** | Rewrites WebAssembly module imports/exports for worker encapsulation. Embeds workers so they survive proxying. |
| **Web Worker rewriting** | `importScripts()` calls inside workers are rewritten. Workers get their own ScramjetClient instance with all the same hooks (storage isolation, cookie proxying, etc.) applied in the `WorkerGlobalScope` realm. |
| **`document.write()` interception** | Wired to the `IncrementalHtmlRewriter` which parses, rewrites, and re-emits HTML in real-time as the page calls `document.write()` dynamically. |
| **URL rewriting everywhere** | Normal URLs, `blob:` URLs (prefix-embedded), `data:` URLs (converted to blobs if >2MB), `mailto:`/`about:` (passed through), iframe `topFrame`/`parentFrame` parameters, module vs classic script URLs, and length-guard fallback to longer encodings. |

### Privacy & Security Features

| Feature | Details |
| ------- | ------- |
| **Security levels** | `strict` / `balanced` / `permissive` presets that select default values for security-related flags. Per-site overrides via `siteFlags` regex matching. |
| **WebRTC blocking** | When `blockWebRTC` is enabled, wraps `RTCPeerConnection` to strip local-IP-leaking ICE candidates. Host candidates replaced with dummy `0.0.0.0` entries. SDP descriptions scrubbed via `scrubSdp()`. |
| **Fingerprint randomization** | When `spoofFingerprint` is enabled: canvas `getImageData` pixels get deterministic per-session noise; `toDataURL` gets a per-session suffix; WebGL `getParameter` returns generic vendor/renderer strings; `readPixels` gets pixel noise; WebGL `getShaderPrecisionFormat` results are fudged (so shader-hash detectors can't match known VM signatures); `AudioContext.sampleRate` nudged by ±2Hz; timezone offset shifted to a fixed per-session target; `Intl.DateTimeFormat.resolvedOptions().timeZone` reports the matching IANA zone. All seeded from `mulberry32(frameId + pageUrl)` for stability within a session. |
| **Behavioral biometrics spoofing** | When `spoofBehavior` is enabled: trusted `mousemove` events are forwarded with a tiny per-session jitter (the pointer path is never perfectly straight), and a click without any preceding movement gets a short synthesized "drift" of mousemove events arcing into the click position. Defeats detectors (DataDome, Kasada, Turnstile) that flag click-without-move as automation. Purely additive — no real input is ever blocked or altered. |
| **WebGPU fingerprint spoofing** | When `spoofWebGpu` is enabled, everything `GPUAdapter.requestAdapter()` exposes — the `limits` table (which encodes the exact GPU/driver generation), `requestAdapterInfo()`, and `requestDevice()` — is replaced with a deterministic per-session **"GPU tier"**: one of three coherent, real-world value sets (NVIDIA, Intel, or AMD-class), so the reported GPU never matches the real device but stays mutually consistent and shaders still compile. Spec-pinned limits (`maxBindGroups`, `maxVertexBuffers`, …) are never touched; the tier derives from the fingerprint seed and agrees with the Browser Profile's WebGL vendor so the WebGL and WebGPU surfaces can't contradict each other. |
| **WebCodecs / media-capability spoofing** | When `spoofCodecs` is enabled, the codec-support matrix gets deterministic per-session noise: `Video/AudioEncoder/Decoder.isConfigSupported()` probes flip rare codecs to "unsupported" (~25% per session) and `MediaCapabilities.decodingInfo()/encodingInfo()` nudge the `powerEfficiency` hint down a notch for a deterministic subset of signatures. Mainstream codecs (`avc1`, `vp09`, `av01`, `opus`, `mp4a`, …) are never flipped — real playback keeps working; only the fingerprint signals (which correlate with installed GPU/drivers) are disturbed. |
| **Micro-timing normalization** | When `normalizeTiming` is enabled, page-visible clocks (`performance.now()`, `Date.now()`, `new Date()`, `performance.timeOrigin`) are shifted by a deterministic per-session offset plus a slow sine drift (~1ms amplitude), so execution-delta probes (Kasada, Shape Security) can't detect the latency signature the proxy's own hooks add to every intercepted call. Monotonicity and the Date/performance cross-check stay within native jitter, and the drift is a pure function of the *real* clock so it can't be inverted or calibrated out from page-visible time. |
| **Font fingerprint protection** | `FontFace` constructor proxied so webfonts load through the proxy; `measureText` results nudged by a deterministic per-session factor so font-enumeration probes can't measure installed-font differences. |
| **Client Hints (Sec-CH-UA) management** | Tracks `Accept-CH` response headers per origin and emits the requested `Sec-CH-UA*` hints from the active Browser Profile on subsequent requests. Outbound header block is ordered Chrome-style for HTTP/2 header-ordering fingerprints. Pass-through wins when the real browser already sent a hint. |
| **Browser Profiles** | Consistent identities (Chrome/Win, Chrome/macOS, Safari/macOS) pinning UA, `Sec-CH-UA*`, timezone, language(s), screen size and WebGL strings together — no "Frankenstein browser" mismatches. Selectable in demo Settings. |
| **Hardware spoofing** | `navigator.hardwareConcurrency` reported as 8, `navigator.deviceMemory` reported as 8. |
| **Service worker isolation** | `navigator.serviceWorker` stub installed: `controller: null`, `register()` rejects with `SecurityError`, `getRegistration(s)` resolves `null`/`[]`, `ready` never settles. Prevents proxied sites from registering SWs that could intercept all tabs on the proxy origin. |
| **Storage isolation** | `localStorage`/`sessionStorage` proxied with per-frame key prefixes (`<host>@<frameNamespace>@`). IndexedDB and OPFS namespaced per frame. Cache API intercepted. |
| **Cookie jar** | Full cookie store with domain/path/max-age/expiry enforcement, SameSite-aware retrieval (strict/lax/cross-site contexts), `__Secure-`/`__Host-` prefix handling, and `dump()`/`load()` for snapshots. Persisted to IndexedDB with a migration path. |
| **CSP emulation** | Instead of deleting `Content-Security-Policy`, relaxes it: drops directives that break proxying (`sandbox`, `trusted_types`, `require-trusted-types-for`, `require-sri-for`), rewrites `frame-ancestors` to the proxy origin, injects runtime sources (`'unsafe-inline' 'unsafe-eval' blob: data: <proxy-origin>`). Applied to both `content-security-policy` and `content-security-policy-report-only`. |
| **Frame-busting countermeasures** | `top`/`parent` access neutralized via `no-op frameBustLocation` for foreign windows. `window.frameElement` access trapped. |
| **Fetch-metadata fidelity** | `Sec-Fetch-*` headers and `Referer` rebuilt from tracked navigation history. Cross-site redirect chains tracked for SameSite enforcement propagation. |

### Reliability & Performance Features

| Feature | Details |
| ------- | ------- |
| **Two-level asset cache** | Level 1: in-memory `Map<canonicalKey, Map<framePrefix, CachedEntry>>` keyed by unrewritten URL + cookie-context fingerprint (controller id). Level 2: Cache API persistence (`scramjet-asset-cache-v1`) that survives SW restarts. Only GET requests for image/font/media destinations, only fresh entries (min `max-age=300s`), only 200 responses, max 4MB per entry, max 512 total entries with LRU-ish eviction. Proxy-injected `sj$…` params stripped from keys. |
| **30s RPC timeouts** | Every controller round trip has a hard timeout. On timeout, the SW synthesizes a 504 (or a friendly retry page for documents) instead of hanging the tab indefinitely. |
| **Per-tab circuit breaker** | After 5 consecutive failures, the tab's circuit opens for a 15-second cooldown. Requests fail fast with a synthetic error page. Any success resets the counter. |
| **Backpressure** | In-flight controller round trips capped at 12–30 per tab (derived from `navigator.deviceMemory`). Non-navigation requests queue in FIFO order. Navigation requests always bypass the gate since they drive the visible UI. |
| **Self-healing transports** | `auto` mode probes every *supported* transport in priority order (currently epoxy → libcurl) at startup — constructs each, runs `init()`, then makes a live 5-second HTTPS health-check request **to a real external endpoint through the tunnel** (not the proxy's own origin), so a transport whose TLS stack can't actually reach arbitrary hosts is rejected. The same probe runs on a 30s interval and on every transport error, and the Settings page honors `auto` the same way at apply-time. Unsupported transports (WebTransport/impersonate-wasm/WebRTC-bridge) are disabled in the dropdown with the reason shown and skipped by the cascade. Status/counters/failures/last-reconnect surfaced in the demo's performance dashboard. |
| **LLM "AI heal" (opt-in)** | When enabled in Settings (OFF by default): every JS error in a proxied page is reported to the demo, which asks a Groq/OpenRouter LLM for a patched version of the failing script and re-injects it. Rotates through ALL configured keys (Settings key → Settings extra keys → `VITE_GROQ_API_KEY[_2.._5]`) on 401/403/429/5xx. Sending site code to the LLM is a separate privacy toggle. |
| **Prometheus /metrics** | GET `/metrics` on the wisp/bootstrap server returns Prometheus-format counters and gauges: HTTP requests by kind, Wisp connections (total + active), proxy pool routed/direct/health failures, process memory and uptime. |
| **One-shot retry** | A request that fails on a dead transport is retried once against the replacement transport (`maybeReplaceTransport`). Failures are recorded for diagnostics. |
| **Robust cookie sync** | Every cookie operation gets a monotonic sequence number. Broadcast to all clients via postMessage. Clients apply operations in order (ignoring anything ≤ last applied seq) and ACK. SW retries un-ACKed broadcasts with exponential backoff (1.5s timeout, up to 4 attempts). Navigation responses embed the cookie jar snapshot in the inject script so freshly-loaded pages get consistent cookies without awaiting an ACK. |

### Demo App Features

| Feature | Details |
| ------- | ------- |
| **Multi-tab browser** | Per-tab iframe creation, deferred until `controller.wait()`, tab strip with close/new-tab buttons, favicons fetched through the proxy as blob URLs with origin caching. |
| **Omnibox with autocomplete** | Arrow-key navigation, Enter/Escape, ~8 latest history matches, homepage support. Resolves search terms to Google search URLs automatically. |
| **Keyboard shortcuts** | `Ctrl/Cmd+L` focus omnibox, `Ctrl/Cmd+T` new tab, `Ctrl/Cmd+W` close tab. |
| **Settings page** | Transport selection (libcurl, epoxy, or **auto** — which now health-checks candidates before applying), Wisp URL, homepage, request cap, full flag editor (every `ScramjetFlags` toggle, applied live to the running controller), and security level selection. |
| **Import / Export** | Exports entire state (settings, flags, cookie jar) as versioned JSON. Re-imports via hidden file input with validation, normalization, and cookie jar restoration through `cookieJar.load()`. |
| **Request viewer** | Live per-request log: URL, status, destination, body size, TTFB (`ttfbMs`), and rewrite latency (`rewriteMs`). |
| **Performance dashboard** | Live aggregates: total requests, avg total time, avg TTFB, avg rewrite latency, errors, response bytes. SW cache stats (hit ratio, hits, misses, entries, blocked, tabs, in-flight). Memory usage (`performance.memory`). Transport health cards (status, checks, failures, last checked, last reconnect). |
| **Personas / Workspaces** | Complete identities saved as zero-knowledge workspaces: Browser Profile, cookie jar, Wisp route, fingerprint seed, transport, flags and home page bundled together. Set a master password (PBKDF2-SHA256/310k + AES-256-GCM) to encrypt the workspace store **at rest** — only the ciphertext envelope ever touches localStorage, the key lives in memory only and is never persisted or sent anywhere. Lock/unlock, snapshot the current identity, apply, refresh, rename, and delete workspaces. Encrypted **export/import** (`.sjpersona` blobs that need the password to decrypt) and **zero-knowledge sync** to any dumb key-value endpoint (POST/PUT ciphertext only — the server stores bytes it can't read). Because each workspace pins a reproducible `fingerprintSeed`, the same workspace produces the same fingerprint on every device. |
| **Network Boss panel** | Live status for the TLS-impersonation engine and the HTTP/3 / WebTransport surface: engine (node:tls emulation vs curl-impersonate), profile list with expected JA3/JA4, **self-tests** that capture the ClientHello the server *actually emits* on the wire and diff JA3/JA4 against the target, an **impersonated fetch** box, and the h3 manifest result with a live "advertise Alt-Svc h3" toggle. |
| **Ghost inspector** | In-page view of the `__scramjetDebug` bridge (mirrors the `packages/ghost` Chrome extension): shows whether the debug bridge is live, translates proxy-prefixed URLs back to clean forms (and reconstructs the proxied form), and keeps a live translated request log. |
| **TLS impersonation engine** | The bootstrap server speaks HTTPS with a browser-shaped handshake: `node:tls` emulation (cipher orders, TLS 1.3 suites, sigalgs, ALPN) by default, or **byte-exact** curl-impersonate when a BoringSSL-patched binary is installed (`CURL_IMPERSONATE_BIN`). Exposed over `/impersonate/profiles`, `/impersonate/test`, `/impersonate/fetch`, `/impersonate/h3` and the h3/WebTransport manifest `/.well-known/scramjet-http3.json`; the same routes are proxied onto the demo origin in dev so the panel works in a Codespace. |
| **HTTP/3 & WebTransport readiness** | Honest capability reporting: the bootstrap server serves `/.well-known/scramjet-http3.json` and an `Alt-Svc` header (env `SCRAMJET_H3_ALT_SVC`), and documents a **WebTransport gateway contract** — any QUIC-terminating front end (Cloudflare, NGINX + nghttp3, Envoy, Caddy) can route `h3`/WebTransport to `/wt/` so the wisp tunnel rides UDP up to the edge instead of WebSockets/TCP. Node's own HTTP server has no QUIC stack, so the demo tells you whether a deployment actually reaches browsers over h3. |

---

## Architecture

```mermaid
flowchart TD
    Browser["🌐 Browser"]
    Frame["🖼️ Iframe — rewritten site<br/><sub>/~sj/&lt;controllerId&gt;/&lt;frameId&gt;/&lt;encoded-url&gt;</sub>"]
    SW["⚙️ Service Worker<br/><sub>routing · cache · blocklist · breaker</sub>"]
    Controller["🎛️ Controller — hidden iframe<br/><sub>fetch pipeline · cookie jar</sub>"]
    Transport["🧱 WASM Transport<br/><sub>libcurl / epoxy</sub>"]
    Wisp["📡 Wisp WebSocket Server"]
    Site["🌍 Real Site"]

    Browser -->|"loads"| Frame
    Frame -->|"fetch prefixed URL"| SW
    SW -->|"RPC over MessageChannel<br/>(typed, transferables)"| Controller
    Controller -->|"fetch + rewrite"| Transport
    Transport -->|"WebSocket tunnel"| Wisp
    Wisp -->|"encrypted"| Site
    Site -.->|"response streams back,<br/>rewritten incrementally"| SW
```

Flopy's architecture centers on one insight: **if you rewrite the site itself, you don't have to trust it.** Every document, script, stylesheet, and worker is parsed and transformed on its way through the proxy. HTML streams through an incremental rewriter that flushes completed content immediately. JavaScript passes through a custom Rust rewriter compiled to WASM. CSS, WASM, and Web Workers get their own dedicated rewriters. The output is a page that believes it's running on its real origin while actually living in an iframe on the proxy's origin, with every network request funneled through a service worker and a hidden controller iframe.

That funnel is where reliability happens. The service worker sits in front of every request and can answer it three ways: a blocklisted request never opens a connection at all (synthetic 200), a fresh asset comes straight from the two-level cache without waking the controller, and everything else rides a typed `MessageChannel` RPC to the controller, which does the actual fetch through a WASM transport over a Wisp WebSocket tunnel. Timeouts, circuit breakers, backpressure queues, cookie-sync retries, and transport health checks are all layers on that funnel, so a hung tunnel degrades to a clear error page instead of a dead tab.

The runtime client (`packages/core/src/client/`) is injected into every document and worker as inline base64 scripts in the `<head>`. It runs ~40 hooks that patch the page's globals and DOM APIs — rewriting URLs at the DOM level via PropertyDescriptor traps and Proxy interception, isolating storage per-frame, spoofing fingerprint surfaces, and neutralizing escape vectors (service worker registration, frame-busting, WebRTC ICE leakage). A `MutationObserver` sweep acts as a final safety net for dynamically-inserted nodes that bypassed the API traps.

---

## Architecture in depth

<details>
<summary><strong>Click to expand the full architecture documentation</strong></summary>

### 1. The request path

1. The demo renders each site in an `<iframe>` whose URLs are rewritten to the proxy prefix: `/~sj/<controllerId>/<frameId>/<encoded-url>`.
2. The **service worker** (`packages/controller/src/sw.ts`) intercepts everything under a registered tab's prefix. For each request it can take one of three paths, fastest first:
   - **Blocklist**: if the URL matches an ad/tracker pattern, return a synthetic response without opening any connection.
   - **Asset cache**: fresh images/fonts/media are served straight from the two-level cache, skipping the controller entirely.
   - **Controller RPC**: forward to the hidden controller iframe, which does the real fetch.
3. The **controller** (`packages/controller/src/index.ts`) owns the fetch pipeline: one `ScramjetFetchHandler` per tab frame, a `CookieJar`, the transport, and persistence. It performs the request through a WASM proxy transport (libcurl or epoxy) inside the Wisp tunnel — the browser's own networking never touches the destination.
4. The response is **rewritten as it streams back** and returned through the same MessageChannel with transferables.
5. The inject script (see below) installs the runtime client inside the page, which keeps everything consistent afterwards.

### 2. The RPC layer (`packages/rpc`)

`RpcHelper<Local, Remote>` provides fully-typed request/response over a `MessagePort`. Requests are envelopes `{ [channelId]: { $type, $token, $method, $args } }`; responses carry `$data` or `$error` plus a transfer list so bodies (streams, buffers, ports) move without copying. It's used for every boundary: SW ↔ controller (`Controllerbound`/`SWbound`), controller ↔ transport (`TransportToController`), and page ↔ controller.

### 3. The service worker (`packages/controller/src/sw.ts`)

The SW is deliberately the smartest piece — it's the only code that runs on every request before a connection opens:

- **Two-level asset cache.** Level 1 is an in-memory `Map<canonicalKey, Map<framePrefix, CachedEntry>>`; level 2 is Cache API persistence (`scramjet-asset-cache-v1`) that survives SW restarts, with a per-tab index for eviction. The canonical key is the *unrewritten* URL plus a cookie-context fingerprint (the controller id — each controller owns its cookie jar), so two tabs of the same controller serving the same image share one entry instead of paying a full RPC round trip each. Only fresh entries are served (min `Cache-Control: max-age=300s`, or `Expires`), `no-store`/`reload`/`no-cache` request modes are always honored, only 200 responses are cached, only image/font/audio/video content-types qualify, entries cap at 4 MB and 512 total (LRU-ish eviction by insertion order, canceling evicted bodies), and proxy-injected `sj$…` query params are stripped from keys so metadata doesn't fragment the cache.

- **Request timeout + circuit breaker.** Every controller RPC gets a hard 30 s timeout (`withTimeout`); on timeout the SW synthesizes a 504 (or a friendly retry page for documents). After 5 consecutive failures a tab's circuit opens for a 15 s cooldown, failing fast instead of piling requests onto a dead controller; any success resets the counter.

- **Backpressure.** In-flight controller round trips are capped at 12–30 per tab (`MAX_INFLIGHT_PER_TAB`/`maxInflightPerTab()`), derived from `navigator.deviceMemory`; non-navigation requests queue in FIFO order until a slot frees, while navigation requests always bypass the gate since they drive the visible UI.

- **Ad/tracker blocking.** A hosts-file-style suffix match with a minimal default list (doubleclick.net, googlesyndication.com, facebook.com/tr, etc.) plus `regex:`-prefixed patterns. Documents get a small placeholder page (with the blocked URL HTML-escaped); scripts/images/media get a synthetic 200 with an empty body so pages don't hang or fail ugly. The list is replaceable at runtime from the controller page via `$controller$setBlocklist`.

- **Cookie sync.** Every cookie operation gets a monotonic sequence number. The SW broadcasts to all clients; clients apply operations in order and ACK; the SW retries un-ACKed broadcasts with exponential backoff (1.5 s timeout, up to 4 attempts). Navigation fetches carry the cookie jar snapshot embedded in the inject script instead of awaiting an ACK (the destination page doesn't have the client loaded yet) — the SW knows this because navigation destinations never require an ACK. The current seq is also handed to the controller at init so navigation responses can embed it, letting a freshly loaded page detect stale broadcasts.

- **Debug logging.** Toggle at registration time with `?sjdebug=1` on the SW URL or at runtime by posting `$controller$setDebug`; logs every intercepted request with its outcome (cache hit, controller round trip, failure).

- **Tab lifecycle.** Tabs register via `$controller$init` (with a MessagePort), and on `$controller$destroy` the SW evicts that tab's entries from the shared store. A `setTimeout` after activation broadcasts `$controller$swrevive` so all clients re-send their ports if the SW restarted.

- **SW stats.** `swStats` counters (`assetCacheHits`, `assetCacheMisses`, `blocked`) plus `assetCacheEntries`, `tabs`, and `inFlight`, readable by the demo via the `getStats` RPC.

- **Graceful degradation.** A tunnel-down 504 document page (HTML-escaped URL, no inline handlers a strict CSP would kill) with a retry button, and a 500 page for internal SW errors.

### 4. The controller (`packages/controller/src/index.ts`)

- **`Controller`** — one per tab: registers with the SW, spins up the transport, loads the Scramjet WASM, revives after SW restarts, and owns cookie persistence (`idb`-backed `PersistedCookieState` with a migration path, written on a coalesced sync promise).

- **`Frame`** — one per iframe: assigns a unique prefix (`/~sj/<controllerId>/<frameId>/`), builds the `ScramjetContext` (config, prefix, cookie jar, codec, inject-script generators), and hosts the `ScramjetFetchHandler`. Supports plugin installation (`install`/`getPlugin`) with dependency validation, plus `back()`/`forward()`/`reload()`/`go()`.

- **Remote transport bridging** — when the transport lives in a different realm, a `RemoteTransport` (in `inject.ts`) adapts it over a MessagePort: `init`/`connect` (WebSockets over a second MessageChannel) `/request`/`sendSetCookie`.

- **Cookies** — the controller reads/writes the jar on every `set-cookie`, persists, and propagates via the SW broadcast. Navigation responses embed `{ cookies: jar.dump(), seq }` into the inject script so the destination page boots with a consistent snapshot.

- **History tracking** — documents push `{ url, refererPolicy }` into a `TrackedHistoryState` so `document.referrer` and referrer-policy remain correct across navigation.

### 5. The fetch pipeline (`packages/core/src/fetch`)

The `ScramjetFetchHandler` (`fetch.ts`) orchestration, step by step:

1. **Parse** (`parse.ts`) — the request URL is decoded from its prefix; a bespoke `QP` query-param codec round-trips the original query string.
2. **Tap hooks** — a `Tap`-based plugin event lets integrations intercept requests before any network I/O and short-circuit with a synthetic response.
3. **`blob:`/`data:` handling** — those fetches never hit the network; they're served from the origin by `fetchBlobUrl`/`fetchDataUrl` backends.
4. **Request header rewriting** (`headers.ts`) — `Sec-Fetch-*` metadata is recomputed from the real (proxied) context, `Referer` is rebuilt from tracked history, credentials are attached per the site's cookie context, and browser-only headers are scrubbed.
5. **Network fetch** — through the proxy transport with a `BareResponse`; the transferable body is forwarded.
6. **Cookie intake** — raw `set-cookie` headers go to the jar *before* header rewriting so the proxy's own header transformation can't corrupt them.
7. **Response header rewriting** (`headers.ts`) — security- and spoofing-sensitive headers are deleted (`SEC_HEADERS`: COEP/COOP/CORP, `expect-ct`, `feature-policy`, `origin-isolation`, HSTS, `upgrade-insecure_requests`, `x-content-type-options`, `x-frame-options`, `clear-site-data`, and more), URL-bearing headers (`location`, `content-location`, `referer`) are rewritten, and CSP is **emulated** by relaxation (below).
8. **Redirect handling** — `location` is rewritten into the proxy prefix; cross-site redirect chains track SameSite context so the final destination enforces the right cookie restrictions; redirects to the loopback / non-trustworthy hosts get special treatment.
9. **Body rewriting** (`body.ts`) — by MIME type: HTML goes through the streaming rewriter, JS through the WASM rewriter (with source maps), CSS through the CSS rewriter, WASM gets rewritten for worker encapsulation — or the body streams through untouched (with an 8 MB cap on buffered rewrites so huge non-rewritten payloads never balloon memory).

### 6. The rewrite engine (`packages/core/src/shared/rewriters`, `packages/core/rewriter`)

- **JS rewriter** — a custom **Rust rewriter compiled to WASM** (`rewriter/` crate: `js`, `transform`, `native` workspaces). It rewrites member access, computed access, imports, function calls, destructuring, classes, and more, under the control of per-flag behavior (`scramitize`, `destructureRewrites`, `allowInvalidJs`, …) and global hook identifiers (`$scramjet$wrap`, `$scramjet$import`, …). Instances are pooled (`MAX_POOL_SIZE = 16`, guarded `initSync` so the module compiles once) and each carries its own memory; the pool returns fresh instances beyond the cap (correctness first) but only retains up to it. Output can be bytes or text, with source maps returned alongside.

- **HTML rewriter** (`html.ts`) — two modes. `IncrementalHtmlRewriter` handles `document.write()`/`innerHTML`-style rewriting with a `DomHandler`-based parser and completed-element tracking. `StreamingHtmlRewriter` (used for network documents) is a character-streaming parser that rewrites *only the currently-open tag* and flushes completed content immediately; it handles foreign content (`svg`/`math` with their integration points and attribute-name maps), raw-text elements, `srcset` rewriting, event-attribute rewriting, declarative-refresh interception (`refresh.ts`), and script/style block type handling (`mime.ts`). A shared `htmlRules.ts` table maps every URL-bearing attribute (`src`, `href`, `action`, `formaction`, `poster`, `xlink:href`, …) to the right rewrite function.

- **CSS rewriter** — rewrites `url(...)`, `@import`, and `src` references inside style sheets and inline styles, with an unrewriter for the reverse direction.

- **WASM rewriter** — embeds workers/WASM loading so it survives proxying (`encapsulateWorkers`), with an unrewrite path for `blob:` forms.

- **URL rewriter** (`url.ts`) — the prefixing/unprefixing core: normal URLs, `blob:` URLs (prefix-embedded), `data:` URLs, iframe `topFrame`/`parentFrame` parameters, module-vs-classic script URLs, and a length guard that falls back to longer encodings when the prefixed URL would exceed the URL length limit.

- **CSP emulation** (`csp.ts`, pure module) — instead of deleting `Content-Security-Policy`, relax it: drop directives that fundamentally break proxying (`sandbox`, `trusted_types`, `require-trusted-types-for`, `require-sri-for`), rewrite `frame-ancestors` to only the proxy origin, and inject the runtime sources — `'unsafe-inline' 'unsafe-eval' blob: data: <prefixOrigin>` into `script-src`/`default-src`, `'unsafe-inline' <prefixOrigin>` into `style-src`, `<prefixOrigin>` into `connect`/`frame`/`child`-src, `blob:`/`data:` into `img`/`media`/`font`/`object`/`src`, `blob:/data:/<prefixOrigin>` into `worker-src`. Sources are deduped, directive names are case-insensitive, and a policy left empty after processing is dropped entirely. Applied to both `content-security-policy` and `content-security-policy-report-only` on documents and iframes.

### 7. The runtime client (`packages/core/src/client`)

`hook()` in `client.ts` auto-discovers every module via `import.meta.webpackContext`, filters by realm (window vs worker vs shared), sorts by declared `order`, and runs each module's `default()` (or `disabled()`). The result is ~40 hooks that patch the page's globals:

**Realm isolation / anti-escape**

- `wrap.ts` — the core wrapper: `$scramjet__location` getter/setter interception, no-op `frameBustLocation` for foreign windows, and the `$scramjet$wrap` trampolines the JS rewriter emits.
- `serviceworker.ts` — a `navigator.serviceWorker` stub: `controller: null`, `register` rejects with `SecurityError`, `getRegistration(s)` resolves `null`/`[]`, `ready` never settles — sites can't register SWs outside the sandbox.
- `realm.ts`, `import.ts`, `postmessage.ts`, `event.ts`, `eval.ts`, `function.ts` — import rewriting, structured-clone-safe postMessage wrapping, event dispatch, indirect eval, and function-construction interception.
- `origin.ts` — `document.origin` and friends report the real site's origin, not the proxy's.

**DOM fidelity**

- `attr.ts` — `NamedNodeMap`/attribute API rewriting so `setAttribute("src", …)` gets prefixed at the DOM level too.
- `element.ts` — script block-type detection, foreign-context tracking (`svg`/`math`), attribute-map collection, and attribute rewriting on creation.
- `document.ts` — `document.write`/`open`/`close` interception wired to the `IncrementalHtmlRewriter`.
- `fragments.ts`, `css.ts`, `fontface.ts`, `style` handling — `createContextualFragment`, `CSSStyleSheet`/`CSSRule` APIs, and `FontFace` URLs.
- `mutation.ts` — a **MutationObserver sweep**: dynamically-inserted nodes get URL-bearing attributes rewritten before they hit the network, with a 200-element-per-flush budget so the sweep stays cheap on hot pages (the next flush picks up where it left off).
- `history.ts`, `location.ts` — history API and location proxying through the prefix.
- `open.ts`, `protocol.ts`, `beacon.ts` — `window.open`, custom protocol handlers, and `navigator.sendBeacon` URL rewriting.

**Privacy & anti-fingerprinting**

- `webrtc.ts` — ICE candidate/SDP scrubbing (local-IP leaks removed from candidates and session descriptions) when `blockWebRTC` is on.
- `hardware.ts` — `navigator.hardwareConcurrency` / `deviceMemory` spoofing when `spoofHardware` is on.
- `fingerprint.ts` — full **fingerprint randomization** when `spoofFingerprint` is on: canvas `getImageData`/`toDataURL` pixel noise, WebGL `getParameter` vendor/renderer strings and `readPixels` noise, AudioContext sample-rate noise, timezone `getTimezoneOffset`/`Intl` offset lies, and screen dimension lies — all driven by a deterministic per-session PRNG (`mulberry32`) seeded from frame id + page URL so each page sees *stable* lies that don't change between reloads.
- `gpu.ts` — **WebGPU** spoofing when `spoofWebGpu` is on: `requestAdapter()` returns a Proxy whose `limits` table, `requestAdapterInfo()`, and `requestDevice()` report a deterministic per-session **GPU tier** (NVIDIA / Intel / AMD class), pinned to the spec minimums that must never change and aligned with the Browser Profile's WebGL vendor so the two GPU surfaces stay coherent.
- `codecs.ts` — **WebCodecs / media-caps** spoofing when `spoofCodecs` is on: the four `isConfigSupported()` probes and `MediaCapabilities.decodingInfo()/encodingInfo()` get deterministic per-session noise (rare codecs ~25% "unsupported", power-efficiency nudged); mainstream codecs are never touched so playback keeps working.
- `timing.ts` — **micro-timing normalization** when `normalizeTiming` is on: `performance.now()`, `Date.now()`, `new Date()`, and `performance.timeOrigin` are shifted by a per-session offset + slow sine drift so anti-bot engines can't calibrate out the proxy's hook latency.
- `ghost.ts` — installs the read-only `window.__scramjetDebug` bridge (DOM/URL introspection + un-rewrite helpers) when the `debugGhost` flag is set or the Ghost extension's `data-scramjet-ghost` marker is present. Exposes only data the page already has; inert unless one of those triggers is active.
- `antiantidebugger.ts` — `console.clear` no-op, `console.log` write-protection.
- `performance.ts` — `performance.getEntries` filtered to hide proxy-prefixed URLs.
- `sourcemaps.ts`, `err.ts`, `error.ts` — source-map-aware stack traces and error capture (`captureErrors`/`cleanErrors` flags).

**Storage & cookies**

- `storage.ts` — `localStorage`/`sessionStorage` proxied with per-frame key prefixes (`<host>@<frameNamespace>@`), with `getItem`/`setItem`/`removeItem`/`clear`/`key`/iteration and property-access semantics all handled.
- `indexeddb.ts`, `opfs.ts` — IndexedDB databases and the Origin Private File System namespaced per frame via the `frameNamespace()` helper (`framenamespace.ts`).
- `caches.ts` — Cache API intercepted so it can't be used to leak across frames.
- `cookie.ts` — `document.cookie` getter/setter wired to the controller's `CookieJar` (reads get the right cookies for the site's origin; writes call `sendSetCookie` to persist and propagate); `cookieStore` is removed since it can't be safely proxied.
- `blob.ts`, `worker.ts`, `caches.ts` — blob URL lifecycle, Worker constructor patching (`encapsulateWorkers`), and cache interceptions.
- `chrome.ts` — miscellaneous chrome hooks.

**The CookieJar** (`shared/cookie.ts`) — a full cookie store: `setCookies`/`getCookies` with domain/path/max-age/expiry enforcement, SameSite-aware retrieval (with the same-site context computed from the real site's domain), and `dump()`/`load()` for snapshots.

**Workers** (`client/worker/`) — the client also installs itself inside Web Workers (`WorkerGlobalScope` realm detection), rewriting `importScripts` so worker code is proxied too.

### 8. Transports & resilience (`packages/bootstrap`)

- **Five transports**: `libcurl` (default), `epoxy`, `auto`, plus two gated registry slots (`webtransport`, `impersonate-wasm`) and a `webrtc-bridge` slot that appear in the UI as disabled until their infrastructure ships.
- **Pluggable transport registry** (`packages/demo/src/transports.ts`): every selectable transport declares a factory, an environment-support check, and a priority in the `auto` cascade. The Settings dropdown disables unsupported transports with the reason inline, and `auto` probes supported candidates in priority order (epoxy → libcurl today). **WebTransport (native QUIC)**, **impersonate-wasm (BoringSSL curl)**, and **WebRTC bridge (P2P)** are registered as first-class slots but gated until their dependencies exist — flipping them on needs no call-site changes. A selected-but-unavailable transport falls back to libcurl with a console warning instead of crashing.
- **`auto` self-healing**: bootstrap probes each candidate in turn — construct, `init()`, then a live 5 s HTTPS health-check request **through the tunnel to a real external endpoint** (not the proxy's own origin) — and keeps the first that works, failing with a clear error only if all fail. The Settings page applies the same probe when you switch to `auto` at run time.
- **Ongoing health checks**: the demo re-checks the transport on a 30 s interval and on every transport error, surfacing status/checks/failures/lastChecked/lastReconnect, and swaps in a freshly-probed transport when the current one dies.
- **One-shot retry**: a request that fails on a dead transport is retried once against the replacement (`maybeReplaceTransport`), then recorded.
- **TLS impersonation engine** (`impersonate.ts` / `impersonate-api.ts`): controls cipher order, TLS 1.3 suites, signature algorithms and ALPN via `node:tls` for best-effort JA3/JA4 emulation, or shells out to a BoringSSL-patched curl-impersonate binary (`CURL_IMPERSONATE_BIN`) for byte-exact fidelity. A loopback self-test captures the ClientHello the server *actually emits*, hashes its JA3/JA4 on the wire, and diffs against the target browser's canonical fingerprint. Endpoints: `/impersonate/profiles`, `/impersonate/test?profile=…`, `/impersonate/fetch` (server-side fetch with a chosen profile), and `/impersonate/h3`.
- **HTTP/3 & WebTransport** (`webtransport.ts`): serves `/.well-known/scramjet-http3.json` and an optional `Alt-Svc` header (`SCRAMJET_H3_ALT_SVC`), plus a WebTransport gateway contract — a QUIC-terminating front end (Cloudflare/NGINX+nghttp3/Envoy/Caddy) can proxy h3/WebTransport to the configured gateway path (`SCRAMJET_WT_PATH`, default `/wt/`) so wisp rides UDP to the edge. The demo can toggle Alt-Svc advertising live via `POST /impersonate/h3`.
- **Wisp token auth**: optional shared secret enforced at the HTTP upgrade layer on both the dev server and the bootstrap server (`wispTokenMatches`: constant-time XOR accumulation with a length fast-path). The bootstrap client and dev server stamp the Wisp URL with `?token=` so browsers always send it.
- **Proxy pool**: `ProxyPool`/`ProxySocketFactory` with `WispProxyTCPSocket`/`WispProxyUDPSocket` — every tunneled connection routes through configured proxies when `PROXY_POOL` is set.
- **Bootstrap server**: serves the pinned, version-fetched Scramjet controller/libcurl/epoxy packages (fetched from the registry, unpacked from tarballs, pinned to major versions) plus the Wisp endpoint, and hosts the controller iframe page. `warnOnUrlEscape` guards against sites URL-escaping the prefix. During `pnpm dev`, the Vite dev server proxies `/impersonate`, `/metrics`, and `/.well-known` onto the bootstrap server so the Network Boss panel resolves from the demo origin.

### 9. The demo app (`packages/demo` — Vite + Dreamland)

- **Browser** (`BrowserView.tsx`): multi-tab browsing with imperative per-tab iframe creation (frames deferred until `controller.wait()`), a tab strip with close/new-tab buttons, favicons fetched *through the proxy* and served as blob URLs with an origin cache, and an omnibox with history autocomplete (arrow-key navigation, Enter/Escape, ~8 latest matches, capped history) plus homepage support. Each frame wires `cachePlugin`, `UrlWatcherPlugin` (keeps the tab's URL/title/history in sync), and `CatchEscapedLinksPlugin` (re-hijacks links that slip out of the proxy).
- **Keyboard shortcuts** (`App.tsx`): `Ctrl/Cmd+L` focus omnibox, `Ctrl/Cmd+T` new tab, `Ctrl/Cmd+W` close tab.
- **Settings** (`SettingsPage.tsx`): transport, Wisp URL, homepage, request cap, plus full flag editor (`FlagEditor.tsx` — every `ScramjetFlags` toggle, applied live to the running controller) and security level.
- **Personas / Workspaces** (`PersonasPage.tsx`, `persona.ts`): lock/unlock card, workspace grid (apply / refresh snapshot / rename / delete), master-password set/re-encrypt, zero-knowledge sync, and encrypted export/import — see the Personas row in the feature tables.
- **Network Boss** (`ImpersonateView.tsx`): profile cards with expected JA3/JA4 and self-test buttons, impersonated fetch console, and the HTTP/3 & WebTransport manifest card with live Alt-Svc toggle.
- **Ghost inspector** (`GhostPage.tsx`): bridge liveness probe, URL translation box, and a live translated view of the proxied request log.
- **Import / Export**: the entire state (settings, flags, and the controller's cookie jar) exports as a versioned JSON file and re-imports via a hidden file input — validated, normalized, and applied (jar restored through `cookieJar.load` + `persistCookies`) for reproducible debugging.
- **Request viewer** (`RequestViewer.tsx`): live per-request log — URL, status, destination, body size, and now TTFB (`ttfbMs`) and rewrite latency (`rewriteMs`), tracked via a `requestTtfbAtByRequest` WeakMap.
- **Performance dashboard** (`PerformanceView.tsx`): live aggregates from the request log (total, avg total time, avg TTFB, avg rewrite latency, errors, response bytes), SW cache stats (hit ratio, hits/misses, entries, blocked requests, tabs, in-flight) from the `getStats` RPC, memory usage (`performance.memory`), and transport health cards (status, checks, failures, last checked/reconnect) from `transportHealthState`.
- **Playground** (`Playground.tsx`): an experimental page for exercising the rewrite engine directly.

</details>

---

## Monorepo layout

| Package | Description |
| ------- | ----------- |
| `packages/core` | The rewrite engine + client library (`@mercuryworkshop/scramjet`): Rust/WASM JS rewriter, HTML/CSS/WASM rewriters, CSP emulation, URL rewriting, the fetch pipeline, and ~40 runtime client hooks (including WebGPU/WebCodecs/timing/behavior fingerprint spoofing and the Ghost debug bridge). |
| `packages/controller` | Hidden controller iframe + service worker: request interception, RPC plumbing, cookie jar + sync, two-level asset cache, blocklist, circuit breaker, backpressure, and SW stats. |
| `packages/bootstrap` | Server + client for serving prebuilt Scramjet assets, hosting a Wisp server (optional token auth, proxy pool), fetching pinned controller/libcurl/epoxy packages, the self-healing transport bootstrapping, plus the TLS-impersonation engine and the HTTP/3 / WebTransport manifest endpoints. |
| `packages/demo` | The demo web app (Vite + Dreamland): browser, settings, request viewer, performance dashboard, playground, personas/workspaces, Network Boss, and Ghost inspector. |
| `packages/rpc` | Typed MessageChannel RPC helper used on every boundary. |
| `packages/utils` | Controller-side plugins: HTTP cache plugin, URL watcher, catch-escaped-links, link handler, event handler. |
| `packages/ghost` | Chrome extension (Manifest V3) "proxy debug companion": split-screen Rewritten vs Original DOM view and live translation of proxied Network URLs; drives the `__scramjetDebug` bridge via its content-script marker. |
| `packages/create-proxy-app` | CLI scaffolding tool for starting a new Scramjet/Ultraviolet proxy app. |
| `packages/runway` | CDP-based browser test harness (bare + scramjet fixtures). |

## Tests

- `pnpm test:unit` — `node:test` unit tests for the pure, importable modules, run with `--experimental-strip-types`:
  - `tests/ci/csp.test.ts` — CSP relaxation: source injection per directive, dropped directives (`sandbox`/`trusted_types`/`require-sri-for`), `frame-ancestors` rewrite, empty-policy shrink, source dedup, case-insensitivity, whitespace tolerance, nonce behavior.
  - `tests/ci/set-cookie-parser.test.ts` — Set-Cookie parsing: attributes, `=` in values, Expires dates, control chars, 4096-byte pair cap, `__Secure-`/`__Host-` prefixes, comma-splitting rules (only splits at commas followed by a cookie pair).
  - `tests/ci/wisp-auth.test.ts` — constant-time token comparison, length fast-path, token URL stamping and encoding.
- `pnpm test:package` — AVA suite validating the distribution packages (bundles, source maps, type declarations).

## Contributing

PRs are welcome! This project is young and every issue filed helps.

- **Found a site that breaks?** Open an issue with the URL, what you expected, and what happened. Repro details (console errors, screenshot, browser version) make it twice as fast to fix.
- **Want to add a test?** Check `tests/ci/` for the `node:test` patterns, or `tests/ci/packageValidation.js` for the AVA patterns.
- **Working on the rewriter?** See the Prerequisites section for the pinned `wasm-bindgen`/`wasm-opt` toolchain, and read the docs in `packages/core/rewriter/`.
- **Style** — tab-indented TypeScript, no comments unless they earn their place, `pnpm dev` for a live smoke test.

A fuller contributing guide is on the way — until then, the quickest path is a small, focused PR with a reproduction.

## License

[AGPL-3.0-only](./LICENSE) — inherited from the Scramjet codebase this project forked from.