# Scramjet Proxy - Error Analysis & Fix Guide

This document lists all confirmed errors preventing the demo from working correctly, their root causes, and the files that need to be fixed.

---

## 1. TypeScript Declaration Generation Failure (packages/core)

**Symptom:** Every dev server start prints:
```
Error generating TypeScript declarations for /workspaces/scarprox/packages/core: Command failed: pnpm exec tsc --project tsconfig.types.json
```

**Root Cause:** 21 pre-existing TypeScript errors in `packages/core` when running `tsc --project tsconfig.types.json`. These are NOT caused by your uncommitted changes (verified by stashing and re-testing — same 21 errors).

**Files to Fix:**
| File | Line(s) | Error |
|------|---------|-------|
| `packages/core/src/client/client.ts` | 457, 466 | Property 'name' does not exist on type 'Element' |
| `packages/core/src/client/client.ts` | 741-777 | Property 'prepareStackTrace' does not exist on type 'ErrorConstructor' (multiple occurrences) |
| `packages/core/src/client/shared/wrap.ts` | 15 | Type 'Window' missing properties from 'typeof globalThis' |
| `packages/core/src/fetch/headers.ts` | 20, 43 | Conversion of `WeakSet<object>` to `_Set<string>` may be a mistake |
| `packages/core/src/fetch/index.ts` | 9 | Module '"./parse"' has no exported member 'ScramjetRequestMode' |
| `packages/core/src/fetch/index.ts` | 113 | Public property 'trackedClients' uses name 'WrappedBrand' from external module |
| `packages/core/src/shared/mime.ts` | 115, 129, 158, 168 | Argument of type 'string' not assignable to parameter of type 'object' |
| `packages/core/src/shared/rewriters/js.ts` | 15 | Property 'stackTraceLimit' does not exist on type 'ErrorConstructor' |
| `packages/core/src/shared/rewriters/js.ts` | 130, 131 | Argument of type 'string \| Uint8Array' not assignable to 'string'; Property 'replace' missing on 'Uint8Array' |
| `packages/core/src/shared/rewriters/url.ts` | 111 | Type 'Uint8Array' not assignable to 'BlobPart' |

**Impact:** Not fatal (dev server continues), but pollutes every log. The plugin catches the error but prints the message.

---

## 2. BROKEN Codespace Loopback Detection (Introduced by Uncommitted Changes)

**File:** `packages/core/src/fetch/headers.ts` (lines 468-469, 568)

**Problem:** The code uses **plain double-quoted strings** containing literal `${process.env.CODESPACE_NAME}` instead of template literals. Even if fixed to template literals, `process.env.CODESPACE_NAME` is **undefined in the browser/SW bundle** (no Vite DefinePlugin for it, verified by grep).

```typescript
// BROKEN - plain strings, no interpolation
if (hostname === "${process.env.CODESPACE_NAME}-4141.app.github.dev" || hostname === "${process.env.CODESPACE_NAME}-4141.app.github.dev.") return true;
if (hostname.endsWith(".${process.env.CODESPACE_NAME}-4141.app.github.dev") || ...) { ... }

// ALSO BROKEN in comments (cosmetic but misleading)
* loopback hostnames (${process.env.CODESPACE_NAME}-4141.app.github.dev, ...
```

**Impact:** The actual codespace hostname (e.g., `musical-fiesta-x5467r5xgj74c9p7g-4141.app.github.dev`) is **NOT recognized as loopback/trustworthy**. This breaks:
- `isPotentiallyTrustworthy()` → referrer headers handled incorrectly
- `computeSameSiteContext()` / `registrableDomain()` → cookie SameSite classification treats the demo origin as an external site
- Google (and other cookie-dependent sites) won't persist cookies properly through the proxy → consent pages, redirects, "not showing what I want"

**Fix Approach:** Derive the hostname at runtime from `self.location.hostname` (available in the Service Worker context where these functions run):

```typescript
function getSelfHost(): string {
    // In SW: self.location.hostname is the codespace host
    return self.location?.hostname ?? "localhost";
}

function isLoopbackHost(hostname: string): boolean {
    const selfHost = getSelfHost();
    if (hostname === selfHost || hostname === selfHost + ".") return true;
    if (hostname.endsWith("." + selfHost) || hostname.endsWith("." + selfHost + ".")) return true;
    // ... existing localhost/::1 checks
}
```

---

## 3. Omnibox Search URL Heuristic Bugs

**File:** `packages/demo/src/pages/BrowserView.tsx` (lines ~207-230, `navigate()` function)

### 3a) Over-aggressive URL detection
```typescript
const hostlike = raw.includes(".") || raw.includes(":") || raw.startsWith("localhost");
```
Queries containing `.` or `:` are treated as hostnames:
- `"youtube.com tutorial"` → `https://youtube.com tutorial` (broken)
- `"hello world. thanks"` → `https://hello world. thanks` (broken)
- `"foo:bar baz"` → `https://foo:bar baz` (broken)

### 3b) Space encoding
`encodeURIComponent(raw)` produces `%20`. The core unwinds this correctly (verified: Node repro shows Google receives `q=hello%20world`), but the raw SW URL shows `%2520` which is confusing. Using `+` for spaces (Google's convention) is cleaner and avoids any edge cases.

### 3c) Google SRP rendering through proxy
Headless test shows iframe title = "Google Search" with **empty body** — Google's results page doesn't render results through the proxy (needs cookies/JS; likely serves consent/JS-mitigation page). Combined with Issue 2 (cookies broken in codespace), search shows nothing/wrong.

**Fix:**
- Tighten the URL-vs-search heuristic (only treat as URL when no spaces + valid domain pattern, e.g., `URL.canParse("https://" + raw)`)
- Consider proxy-friendly default search engine (DuckDuckGo HTML: `https://html.duckduckgo.com/html/?q=`) if Google keeps failing

---

## 4. Tab Layout Regression

**File:** `packages/demo/src/App.tsx`

**Problem:** The `.browser-tabs` (website tabs) row is a flex sibling inside `.top-bar` with `margin-left: auto` — it sits on the **same row** as the section tabs (Browser/Requests/Playground/Settings/Performance) + omnibox, squeezed on the right. The user wants it "like before where its under the browser, requests, playgrounds all that" — i.e., a separate row underneath.

**Fix:** Restructure `.top-bar` into a column:
```html
<div class="top-bar">
  <div class="main-row">        <!-- Row 1: section tabs + omnibox + actions -->
    <div class="tab-bar">...</div>
    <div class="top-actions">...</div>
  </div>
  <div class="browser-tabs">    <!-- Row 2: website tabs -->
    ...
  </div>
</div>
```
CSS: `.top-bar { flex-direction: column; }`, `.main-row { display: flex; }`

---

## 5. Dev Server Crash (ELIFECYCLE) — *Likely Environmental*

**Observed:** 3x in my test runs when the browser was connected and proxied pages requested the demo origin (`musical-fiesta-...-4141.app.github.dev:443` through the proxy). Could **NOT** reproduce with uncaught-exception handlers (server stayed up 15+ min with same traffic).

**Only real server-side error:** the tsc declaration failure (Issue 1). The user's own terminal session didn't show a crash (log ended with "vite connected").

**Action:** Monitor with normal `pnpm dev` in your terminal. If it crashes, capture the actual stack trace. The wrapper I used (`process.on('uncaughtException'...)`) would exit on any real exception.

---

## 6. .env & SettingsPage.tsx — Codespace URL Placeholders

**Files:** `.env`, `packages/demo/src/pages/SettingsPage.tsx`

Same `${process.env.CODESPACE_NAME}` literal string issue — won't interpolate. The SettingsPage hint now uses `globalThis.location?.hostname` which IS the correct runtime approach (matching Issue 2 fix pattern).

---

## Summary: Priority Fix Order

1. **HIGH** — `packages/core/src/fetch/headers.ts`: Fix loopback detection (runtime `self.location.hostname`)
2. **HIGH** — `packages/demo/src/pages/BrowserView.tsx`: Fix omnibox URL heuristic + consider DuckDuckGo fallback
3. **MEDIUM** — `packages/demo/src/App.tsx`: Move browser-tabs to second row
4. **MEDIUM** — `packages/core` TypeScript errors: Fix the 21 TS errors (pre-existing, not your fault)
5. **LOW** — `.env` / `SettingsPage.tsx`: Clean up placeholder strings
6. **MONITOR** — Dev server crash: run `pnpm dev` and watch; likely shell artifact

---

## Quick Verification Commands

```bash
# 1. Test core TypeScript errors
cd packages/core && pnpm exec tsc --project tsconfig.types.json 2>&1 | grep "error TS" | wc -l

# 2. Test omnibox URL heuristic (manual)
# Open demo, type "youtube.com tutorial" — should search, not navigate

# 3. Test tab layout
# Open demo — website tabs should be on their own row under section tabs

# 4. Test Google search in codespace
# Open demo, search "test query" — should show results, not consent/blank
```