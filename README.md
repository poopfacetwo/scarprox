[![CI](https://github.com/Flopyplush/Flopy/actions/workflows/main.yml/badge.svg)](https://github.com/Flopyplush/Flopy/actions/workflows/main.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-22%2B-339933)](https://nodejs.org)
[![Rust](https://img.shields.io/badge/Rust-nightly-000000)](https://www.rust-lang.org)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/Flopyplush/Flopy/pulls)

# Flopy

> **Flopy** is a JavaScript-rewriting web proxy that runs any site inside a sandboxed iframe on your own origin — parsing and transforming the HTML, JS, CSS, and WASM in real time instead of just prefixing URLs. Every request flows through an encrypted Wisp tunnel and is rewritten, cached, and hardened against leaks, breakouts, and fingerprinting before it reaches your screen.

![Flopy Demo](docs/demo.gif)

**→ [Live demo](https://your-deployment.example)** <!-- TODO: point this at a real deployment -->

---

## Table of Contents

- [Why this is hard](#why-this-is-hard)
- [Tested sites](#tested-sites)
- [What it does](#what-it-does)
- [Before & After](#before--after)
- [Quick start](#quick-start)
- [Architecture](#architecture)
- [Architecture in depth](#architecture-in-depth)
- [Monorepo layout](#monorepo-layout)
- [Tests](#tests)
- [Contributing](#contributing)
- [License](#license)

---

## Why this is hard

A web proxy like this has to be, simultaneously: a **browser** (it runs arbitrary pages), a **rewriter** (it must transform every construct sites use to reference their own origin), a **privacy boundary** (it must not leak the user's real identity), and a **reliable network client** (tunnels drop, servers hang). The hard problems, and the design choices we made:

- **Rewriting isn't string replacement.** Scripts are parsed by a custom **Rust rewriter compiled to WASM** (a pool of live instances, each with its own memory) that transforms member access, computed properties, imports, function calls, destructuring, and more — through configurable trampolines injected into the page. HTML is rewritten *incrementally while streaming* so TTFB stays low on multi-MB documents. CSS, WASM, and Web Workers get their own dedicated rewriters. A rewriter that emits invalid code breaks the site; a rewriter that emits *valid but wrong* code breaks silently — so there are dozens of flags for tolerance and debugging.
- **Every reference must be caught twice.** URLs appear in HTML attributes, `srcset`, inline styles, `<style>` blocks, JS strings, `blob:`/`data:` URLs, workers, imports, and redirect headers — and then the *page itself* keeps creating new ones after load. Flopy rewrites at fetch time and then keeps patching at runtime via ~25 DOM/global hooks (including a MutationObserver sweep for dynamically-injected nodes).
- **The page must not escape.** Sites break out of iframes, register service workers, read cookies, and fingerprint the browser. Each vector gets a countermeasure: frame-busting neutralization, a `navigator.serviceWorker` stub, a namespaced cookie jar, per-frame storage isolation, WebRTC ICE scrubbing, hardware and fingerprint spoofing.
- **It must not hang.** RPC calls get hard timeouts, hung controllers trip a per-tab circuit breaker, in-flight requests are capped with FIFO backpressure, transports are health-checked and swapped, and blocked/tunnel-down requests get clean synthetic responses instead of dead tabs.
- **It must be correct under load.** Ten tabs of the same site should share one copy of each image — but only when it's safe (same cookie context, fresh per `Cache-Control`). Cookie writes race with navigation; Flopy sequences them with a monotonic counter, client ACKs, and exponential-backoff retries.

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

## What it does

| ✨ Rewriting | 🛡️ Privacy & Security | ⚡ Reliability & Performance |
| ------------ | ---------------------- | ---------------------------- |
| **Streaming HTML rewriting** — only the open tag is held back, so TTFB stays low on multi-MB pages | **Security levels** — `strict` / `balanced` / `permissive`, per-site overrides included | **Two-level asset cache** — one fetch, N tabs, with TTL/freshness enforcement |
| **Rust/WASM JS rewriter** — parses, rewrites, and emits source maps; pooled instances | **WebRTC blocking** — local IPs never leak via ICE candidates or SDP | **30 s RPC timeouts** + synthetic 504s instead of dead tabs |
| **CSS, WASM & Worker rewriting** — `url()`, `@import`, `importScripts`, the lot | **Fingerprint randomization** — canvas, WebGL, audio, timezone, screen | **Per-tab circuit breaker** — fail fast, cooldown 15 s after 5 failures |
| **CSP emulation** — relaxes policies instead of deleting them | **Ad/tracker blocklist** — suffix + `regex:` patterns, runtime-swappable | **Backpressure** — 12 in-flight per tab, FIFO queue, navigation bypass |
| **DOM-level patching** — MutationObserver sweep for dynamic injections | **Hardware spoofing** — `hardwareConcurrency` / `deviceMemory` lies | **Robust cookie sync** — monotonic seq, client ACKs, backoff retries |
| **URL rewriting everywhere** — `srcset`, `blob:`/`data:`, workers, redirects | **Storage isolation** — per-frame `localStorage`, IndexedDB, OPFS | **Self-healing transports** — `auto` probes libcurl & epoxy at startup |
| **`document.write` interception** — wired to the incremental rewriter | **SW scope-escape stub** — sites can't register their own service workers | **One-shot retry** — dead transport → retry once against the replacement |
| **Fetch-metadata fidelity** — `Sec-Fetch-*` and `Referer` rebuilt from history | **Iframe-busting countermeasures** — `top`/`parent` access neutralized | **Wisp token auth** — constant-time `?token=` gate on upgrades |

---

## Before & After

<table>
  <tr>
    <td align="center">
      <img src="docs/naive-proxy.png" alt="A naive URL-prefix proxy: broken layout, blank page" width="400" /><br />
      <sub><b>Naive URL-prefix proxy</b> — scripts refuse to run, layout falls apart</sub>
    </td>
    <td align="center">
      <img src="docs/flopy-proxy.png" alt="Flopy: the same site rewritten and running" width="400" /><br />
      <sub><b>Flopy</b> — the same site, rewritten at runtime, working as intended</sub>
    </td>
  </tr>
</table>

<!-- TODO: add real screenshots for docs/naive-proxy.png and docs/flopy-proxy.png -->

---

## Quick start

### Prerequisites

| Tool | Version | Notes |
| ---- | ------- | ----- |
| **Node.js** | 22+ | `test:unit` relies on `--experimental-strip-types` |
| **pnpm** | 10+ | Lockfile is `pnpm-lock.yaml` |
| **rustup** | nightly | `rustup default nightly` |
| — `wasm32-unknown-unknown` | — | `rustup target add wasm32-unknown-unknown` |
| — `rust-src` component | — | `rustup component add rust-src` |
| **wasm-bindgen-cli** | 0.2.105 | Pinned — `wasm-bindgen -V` must match |
| **wasm-opt** + **wasm-snip** | latest | `wasm-opt` from Binaryen; `wasm-snip` from GitHub |

### Install & run

```bash
pnpm install
pnpm dev
```

The dev server boots two services:

| Port | Service | Default |
| ---- | ------- | ------- |
| `DEMO_PORT` | Vite dev server hosting the demo app (the browser UI) | `4141` |
| `WISP_PORT` | Wisp WebSocket server used as the transport tunnel | `4142` |

Open the demo URL printed in the banner, type a site into the omnibox, and browse. `pnpm dev:debug` sets `DEBUG=1` for verbose logging.

### Environment variables

| Variable | Purpose |
| -------- | ------- |
| `WISP_TOKEN` | Shared secret required on every Wisp upgrade (`?token=<secret>`). When set, the dev server rejects handshakes without a matching token (constant-time comparison with a length fast-path) and stamps the demo's Wisp URL with the token automatically. Also supported by the bootstrap server; the bootstrap client stamps its URLs the same way. |
| `DEMO_PORT` / `WISP_PORT` | Override the demo / Wisp ports. |
| `VITE_WISP_URL` | Explicit Wisp endpoint (auto-derived for GitHub Codespaces otherwise, using the codespace name and port-forwarding domain). |
| `PROXY_POOL` | JSON config enabling a proxy pool — every tunneled TCP/UDP connection is routed through the pool instead of direct. |

### Building & testing

```bash
# Production bundles for the esmodule + controller entry points
pnpm exec rspack build --mode production --config-name scramjet-esmodule --config-name scramjet-controller

# Unit tests (pure modules: CSP rewriter, Set-Cookie parser, Wisp auth)
pnpm test:unit

# Package-structure validation (AVA)
pnpm test:package
```

Typecheck per package: `pnpm exec tsc --project packages/<name>/tsconfig.json`.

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

Flopy is built around a single insight: **if you rewrite the site itself, you don't have to trust it.** Every document, script, stylesheet, and worker is parsed and transformed on its way through the proxy — HTML streams through an incremental rewriter that flushes completed content immediately, JavaScript passes through a custom Rust rewriter compiled to WASM, and CSS/WASM/workers get dedicated rewriters of their own. The output is a page that believes it's running on its real origin, while actually living in an iframe on yours, with every network request funneled through a service worker and a hidden controller iframe.

That funnel is where reliability happens. The service worker sits in front of every request and can answer it three ways — a blocklisted request never opens a connection at all, a fresh asset comes straight from the two-level cache without waking the controller, and everything else rides a typed MessageChannel RPC to the controller, which does the actual fetch through a WASM transport over a Wisp WebSocket tunnel. Timeouts, circuit breakers, backpressure queues, cookie-sync retries, and transport health checks are all layers on that funnel, so a hung tunnel degrades to a clear error page instead of a dead tab.

<details id="architecture-in-depth">
<summary><strong>🏗️ Architecture in Depth (Click to expand)</strong></summary>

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
- **Backpressure.** In-flight controller round trips are capped at 12 per tab (`MAX_INFLIGHT_PER_TAB`); non-navigation requests queue in FIFO order until a slot frees, while navigation requests always bypass the gate since they drive the visible UI.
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
7. **Response header rewriting** (`headers.ts`) — security- and spoofing-sensitive headers are deleted (`SEC_HEADERS`: COEP/COOP/CORP, `expect-ct`, `feature-policy`, `origin-isolation`, HSTS, `upgrade-insecure-requests`, `x-content-type-options`, `x-frame-options`, `clear-site-data`, and more), URL-bearing headers (`location`, `content-location`, `referer`) are rewritten, and CSP is **emulated** by relaxation (below).
8. **Redirect handling** — `location` is rewritten into the proxy prefix; cross-site redirect chains track SameSite context so the final destination enforces the right cookie restrictions; redirects to the loopback / non-trustworthy hosts get special treatment.
9. **Body rewriting** (`body.ts`) — by MIME type: HTML goes through the streaming rewriter, JS through the WASM rewriter (with source maps), CSS through the CSS rewriter, WASM gets rewritten for worker encapsulation — or the body streams through untouched (with an 8 MB cap on buffered rewrites so huge non-rewritten payloads never balloon memory).

### 6. The rewrite engine (`packages/core/src/shared/rewriters`, `packages/core/rewriter`)

- **JS rewriter** — a custom **Rust rewriter compiled to WASM** (`rewriter/` crate: `js`, `transform`, `native` workspaces). It rewrites member access, computed access, imports, function calls, destructuring, classes, and more, under the control of per-flag behavior (`scramitize`, `destructureRewrites`, `allowInvalidJs`, …) and global hook identifiers (`$scramjet$wrap`, `$scramjet$import`, …). Instances are pooled (`MAX_POOL_SIZE = 16`, guarded `initSync` so the module compiles once) and each carries its own memory; the pool returns fresh instances beyond the cap (correctness first) but only retains up to it. Output can be bytes or text, with source maps returned alongside.
- **HTML rewriter** (`html.ts`) — two modes. `IncrementalHtmlRewriter` handles `document.write()`/`innerHTML`-style rewriting with a `DomHandler`-based parser and completed-element tracking. `StreamingHtmlRewriter` (used for network documents) is a character-streaming parser that rewrites *only the currently-open tag* and flushes completed content immediately; it handles foreign content (`svg`/`math` with their integration points and attribute-name maps), raw-text elements, `srcset` rewriting, event-attribute rewriting, declarative-refresh interception (`refresh.ts`), and script/style block type handling (`mime.ts`). A shared `htmlRules.ts` table maps every URL-bearing attribute (`src`, `href`, `action`, `formaction`, `poster`, `xlink:href`, …) to the right rewrite function.
- **CSS rewriter** — rewrites `url(...)`, `@import`, and `src` references inside style sheets and inline styles, with an unrewriter for the reverse direction.
- **WASM rewriter** — embeds workers/WASM loading so it survives proxying (`encapsulateWorkers`), with an unrewrite path for `blob:` forms.
- **URL rewriter** (`url.ts`) — the prefixing/unprefixing core: normal URLs, `blob:` URLs (prefix-embedded), `data:` URLs, iframe `topFrame`/`parentFrame` parameters, module-vs-classic script URLs, and a length guard that falls back to longer encodings when the prefixed URL would exceed the URL length limit.
- **CSP emulation** (`csp.ts`, pure module) — instead of deleting `Content-Security-Policy`, relax it: drop directives that fundamentally break proxying (`sandbox`, `trusted-types`, `require-trusted-types-for`, `require-sri-for`), rewrite `frame-ancestors` to only the proxy origin, and inject the runtime sources — `'unsafe-inline' 'unsafe-eval' blob: data: <prefixOrigin>` into `script-src`/`default-src`, `'unsafe-inline' <prefixOrigin>` into `style-src`, `<prefixOrigin>` into `connect`/`frame`/`child`-src, `blob:`/`data:` into `img`/`media`/`font`/`object`/`src`, `blob:/data:/<prefixOrigin>` into `worker-src`. Sources are deduped, directive names are case-insensitive, and a policy left empty after processing is dropped entirely. Applied to both `content-security-policy` and `content-security-policy-report-only` on documents and iframes.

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

- **Three transports**: `libcurl` (default), `epoxy`, or `auto`.
- **`auto` self-healing**: bootstrap probes each candidate in turn — construct, `init()`, then a live 5 s health-check request through the tunnel to the proxy's own origin — and keeps the first that works, failing with a clear error only if all fail.
- **Ongoing health checks**: the demo re-checks the transport on an interval and surfaces status/checks/failures/lastChecked/lastReconnect.
- **One-shot retry**: a request that fails on a dead transport is retried once against the replacement (`maybeReplaceTransport`), then recorded.
- **Wisp token auth**: optional shared secret enforced at the HTTP upgrade layer on both the dev server and the bootstrap server (`wispTokenMatches`: constant-time XOR accumulation with a length fast-path). The bootstrap client and dev server stamp the Wisp URL with `?token=` so browsers always send it.
- **Proxy pool**: `ProxyPool`/`ProxySocketFactory` with `WispProxyTCPSocket`/`WispProxyUDPSocket` — every tunneled connection routes through configured proxies when `PROXY_POOL` is set.
- **Bootstrap server**: serves the pinned, version-fetched Scramjet controller/libcurl/epoxy packages (fetched from the registry, unpacked from tarballs, pinned to major versions) plus the Wisp endpoint, and hosts the controller iframe page. `warnOnUrlEscape` guards against sites URL-escaping the prefix.

### 9. The demo app (`packages/demo` — Vite + Dreamland)

- **Browser** (`BrowserView.tsx`): multi-tab browsing with imperative per-tab iframe creation (frames deferred until `controller.wait()`), a tab strip with close/new-tab buttons, favicons fetched *through the proxy* and served as blob URLs with an origin cache, and an omnibox with history autocomplete (arrow-key navigation, Enter/Escape, ~8 latest matches, capped history) plus homepage support. Each frame wires `cachePlugin`, `UrlWatcherPlugin` (keeps the tab's URL/title/history in sync), and `CatchEscapedLinksPlugin` (re-hijacks links that slip out of the proxy).
- **Keyboard shortcuts** (`App.tsx`): `Ctrl/Cmd+L` focus omnibox, `Ctrl/Cmd+T` new tab, `Ctrl/Cmd+W` close tab.
- **Settings** (`SettingsPage.tsx`): transport, Wisp URL, homepage, request cap, plus full flag editor (`FlagEditor.tsx` — every `ScramjetFlags` toggle, applied live to the running controller) and security level.
- **Import / Export**: the entire state (settings, flags, and the controller's cookie jar) exports as a versioned JSON file and re-imports via a hidden file input — validated, normalized, and applied (jar restored through `cookieJar.load` + `persistCookies`) for reproducible debugging.
- **Request viewer** (`RequestViewer.tsx`): live per-request log — URL, status, destination, body size, and now TTFB (`ttfbMs`) and rewrite latency (`rewriteMs`), tracked via a `requestTtfbAtByRequest` WeakMap.
- **Performance dashboard** (`PerformanceView.tsx`): live aggregates from the request log (total, avg total time, avg TTFB, avg rewrite latency, errors, response bytes), SW cache stats (hit ratio, hits/misses, entries, blocked requests, tabs, in-flight) from the `getStats` RPC, memory usage (`performance.memory`), and transport health cards (status, checks, failures, last checked/reconnect) from `transportHealthState`.
- **Playground** (`Playground.tsx`): an experimental page for exercising the rewrite engine directly.

</details>

---

## Monorepo layout

| Package | Description |
| ------- | ----------- |
| `packages/core` | The rewrite engine + client library (`@mercuryworkshop/scramjet`): Rust/WASM JS rewriter, HTML/CSS/WASM rewriters, CSP emulation, URL rewriting, the fetch pipeline, and ~40 runtime client hooks. |
| `packages/controller` | Hidden controller iframe + service worker: request interception, RPC plumbing, cookie jar + sync, two-level asset cache, blocklist, circuit breaker, backpressure, and SW stats. |
| `packages/bootstrap` | Server + client for serving prebuilt Scramjet assets, hosting a Wisp server (optional token auth, proxy pool), fetching pinned controller/libcurl/epoxy packages, and the self-healing transport bootstrapping. |
| `packages/demo` | The demo web app (Vite + Dreamland): browser, settings, request viewer, performance dashboard, playground. |
| `packages/rpc` | Typed MessageChannel RPC helper used on every boundary. |
| `packages/utils` | Controller-side plugins: HTTP cache plugin, URL watcher, catch-escaped-links, link handler, event handler. |
| `packages/create-proxy-app` | CLI scaffolding tool for starting a new Scramjet/Ultraviolet proxy app. |
| `packages/runway` | CDP-based browser test harness (bare + scramjet fixtures). |

## Tests

- `pnpm test:unit` — `node:test` unit tests for the pure, importable modules, run with `--experimental-strip-types`:
  - `tests/ci/csp.test.ts` — CSP relaxation: source injection per directive, dropped directives (`sandbox`/`trusted-types`/`require-sri-for`), `frame-ancestors` rewrite, empty-policy shrink, source dedup, case-insensitivity, whitespace tolerance, nonce behavior.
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
