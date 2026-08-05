// Flopy Ghost content script.
// Injected into every frame (all_frames: true). Two jobs:
//   1. Drop the `data-scramjet-ghost` marker so the runtime's ghost.ts hook
//      auto-enables its `window.__scramjetDebug` bridge without needing the
//      flag toggled manually.
//   2. Relay "snapshot my DOM" requests from the DevTools panel to that
//      bridge. The bridge lives in the *page world*, which an isolated-world
//      content script cannot read directly — so the bridge publishes its
//      state as DOM attributes (`data-scramjet-debug`, `data-scramjet-url`)
//      and answers queries by writing into a placeholder element that the
//      content script created.

(() => {
  if (typeof document === "undefined") return;

  // Auto-enable the runtime bridge in the page world.
  document.documentElement.setAttribute("data-scramjet-ghost", "1");

  const bridgeReady = () => {
    try {
      return (
        document.documentElement.getAttribute("data-scramjet-debug") === "1"
      );
    } catch {
      return false;
    }
  };

  const query = (kind, attempts = 0) => {
    if (!bridgeReady() && attempts < 40) {
      return new Promise((resolve) => {
        setTimeout(() => resolve(query(kind, attempts + 1)), 100);
      });
    }
    if (!bridgeReady()) return Promise.resolve(null);

    return new Promise((resolve) => {
      const holderId =
        "__scramjetGhost_" + Math.random().toString(36).slice(2);
      const holder = document.createElement("div");
      holder.id = holderId;
      holder.style.display = "none";
      document.documentElement.appendChild(holder);
      window.dispatchEvent(
        new CustomEvent("scramjet-ghost-query", {
          detail: { original: kind === "original", holderId },
        })
      );
      // The page-world listener runs synchronously during dispatchEvent and
      // fills the attribute; read it on the next frame so ordering is safe.
      requestAnimationFrame(() => {
        const html = holder.getAttribute("data-result");
        holder.remove();
        resolve(html);
      });
    });
  };

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "GHOST_DEBUG_SNAPSHOT") return false;
    const url =
      document.documentElement.getAttribute("data-scramjet-url") || "";
    Promise.all([query("original"), query("rewritten")]).then(
      ([original, rewritten]) => {
        if (original === null && rewritten === null) {
          sendResponse({ error: "No proxied frame found here." });
          return;
        }
        sendResponse({ url, original: original || "", rewritten: rewritten || "" });
      }
    );
    return true;
  });
})();