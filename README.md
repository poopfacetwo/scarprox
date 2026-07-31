🚀 Performance (The "Faster" Part)
1. Streaming HTML Rewriter for Network Responses
Your IncrementalHtmlRewriter exists but only handles document.write()/innerHTML. For network responses, you fully buffer HTML into memory, rewrite it as a string, then ship the whole thing over MessageChannel. For large SPAs (think 5MB+ HTML dumps from server-side rendering), this is a hard bottleneck.
Action: Use the incremental rewriter for network document responses too. Parse chunks as they arrive from Wisp, flush completed elements through the MessageChannel immediately, and only hold back the currently-open tag. This cuts latency-to-first-byte for the iframe and reduces peak memory in the Controller.
2. Two-Level Asset Cache (Do the "Future Direction" Now)
You acknowledge the N_tabs × N_assets duplication but call it "correctness-over-efficiency." A shared cache with per-tab indexing isn't just nice-to-have — it's essential if someone opens 10 tabs of the same heavy site.
Action: Implement the Map<canonicalUrl, Response> shared store in the SW, keyed by the unrewritten URL + a cookie-context fingerprint. Most real-world blow-up happens within one Controller session anyway. The per-tab index is just a lightweight mapping layer.
3. Compression-Aware Rewriting
You don't mention handling Content-Encoding: gzip/br. If you're buffering text to rewrite it, you must decompress first, then recompress — or skip rewriting compressed responses entirely. Both are expensive.
Action: Negotiate Accept-Encoding: identity on the transport side for text/html/js/css responses, or pipe decompression into the rewriter and recompression into the response stream. For the incremental path, stream through a decompressor → rewriter → compressor pipeline.
4. MessageChannel Backpressure
The SW waits for the Controller to return a full rewritten body. Under load (many tabs, heavy pages), the Controller's message queue can back up with no flow control.
Action: Add backpressure signaling — the SW should be able to pause fetch interception for a tab if the Controller reports queue depth > N, or use transferable ReadableStream objects more aggressively to avoid copying buffers.
5. Size Thresholds for Passthrough
You state "There is no size threshold that falls back to pass-through." This is a self-inflicted wound for e.g. a 50MB JS bundle.
Action: For non-document destinations, if Content-Length > some threshold (say 8MB) and the MIME type isn't critical to rewrite, stream it through untouched. You can still rewrite the src URL that loaded it without touching the body.
🛠️ Features That Would Elevate It
6. Built-in Ad/Tracker Blocking
Ultraviolet proxies are often used for unblocking, but users also want a clean experience. A lightweight blocklist engine (like a hosts-file filter applied at the Controller level before the transport even opens a connection) would differentiate Flopy.
Bonus: If a request is blocked, return a synthetic 200 with an empty body for scripts/images, rather than letting it hang or fail ugly.
7. Anti-Detection / Fingerprint Randomization
You spoof hardwareConcurrency and deviceMemory, but modern fingerprinting goes deeper:
Canvas/WebGL noise injection
AudioContext oscillator fingerprint randomization
Timezone/locale/geolocation spoofing
Screen resolution lying (report iframe size as "screen" size)
These are table stakes for a proxy that claims to "isolate and inspect."
8. DOM Mutation Observer for Dynamic Injection
Sites that inject scripts via document.createElement('script') after load may bypass your initial HTML rewrite. Your client hooks should include a MutationObserver that catches dynamically inserted <script>, <style>, <link>, and <iframe> nodes and rewrites their URLs/srcs before they hit the network.
9. Iframe Busting Countermeasures
Many sites detect they're in an iframe and break out. Since your entire model is iframe-based, this is a compatibility killer.
Intercept window.top, window.parent access
Spoof self === top
Block window.open that tries to escape the prefix
10. LocalStorage/SessionStorage / IndexedDB Isolation
You partition cookies by ephemeral origin, but localStorage and IndexedDB inside the proxied page still share the actual origin (your localhost:4141). Two tabs of the same real site will clobber each other's storage.
Action: Hook localStorage, sessionStorage, and indexedDB in the client library to prefix keys with the frame ID, or proxy them through the Controller to a namespaced store.
11. Keyboard Shortcuts & Omnibox Improvements for the Demo
The demo is your testing ground, but it's also the user-facing product:
Ctrl/Cmd+L to focus omnibox
Ctrl/Cmd+T new tab, Ctrl/Cmd+W close tab
URL autocomplete from history
Favicon support (fetch real favicon through proxy, show in tab)
12. Import/Export Settings & Cookie Jar
For a dev tool, being able to export the cookie jar + settings as JSON and re-import elsewhere is huge for debugging reproducibility.
🏗️ Architecture & Reliability
13. Robust Cookie Sync (Fix the "Most Race-Prone Boundary")
You call this out honestly. Instead of BroadcastChannel + timeout-based ACKs, use a proper queue:
Every cookie operation gets a monotonic sequence number
The Controller applies operations in order, ACKs the last processed seq
The SW retries un-ACKed operations with exponential backoff
Navigation responses embed the jar snapshot plus the seq number, so the page knows if it's stale
14. Request/Response Timeouts & Circuit Breakers
No timeout handling is documented. A hung Wisp connection or dead Controller RPC will hang the tab indefinitely.
Action: Hard timeouts on Controller RPC (say 30s), with a synthetic 504 Gateway Timeout. Circuit breaker on the Wisp transport: if 5 consecutive connections fail, auto-switch transports or show a clear "tunnel down" UI.
15. Graceful Degradation Without Wisp
If the Wisp server is unreachable, the proxy is dead. Could you cache a "last known good" version of pages? Or serve a friendly error page with a retry button instead of a broken iframe?
16. Self-Healing Transport Health Checks
Your "auto" transport probes once at startup. But Wisp can drop mid-session.
Action: Periodic WebSocket ping/pong. On disconnect, auto-reconnect with exponential backoff and briefly queue requests instead of failing them immediately.
🔒 Security Hardening
17. Wisp Server Authentication
Right now any client can connect to your Wisp endpoint. If this is deployed publicly, that's an open proxy.
Action: Token-based auth on Wisp connection, or derive a per-session secret from the Controller's ephemeral origin ID.
18. CSP Emulation (Not Just Removal)
You remove CSP <meta> tags but leave headers. A hostile site could use CSP headers to block your injected scramjet.js. You should parse the original CSP, relax directives that would block your hooks (script-src, connect-src), and apply the modified policy.
19. Prevent SW Scope Escapes
A proxied page registering its own Service Worker could interfere. You mention this as a known limitation. You can mitigate by intercepting navigator.serviceWorker.register in the client hooks and either blocking it or nesting it under a sub-scope.
📊 Observability & DX
20. Performance Metrics Dashboard
The demo has a request viewer. Add:
Time-to-first-byte per request
Rewrite latency (how long the Controller spent mutating)
Cache hit/miss ratio
Memory usage estimate in the Controller
Wisp connection health indicator
21. Automated Test Suite
Not mentioned anywhere. For a project this complex (SW lifecycle, MessageChannel RPC, cookie sync, WASM rewriter), you need:
Unit tests for the regex rewriter (edge cases, false positives)
Integration tests for the full fetch pipeline
SW lifecycle tests (update, revive, controllerchange)