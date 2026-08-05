// Flopy Ghost DevTools panel logic.

const $ = (id) => document.getElementById(id);

let autoRefresh = true;
let refreshTimer = null;
let requestFilter = "";
let allRequests = [];

function setStatus(msg) {
  $("current-url").textContent = msg;
}

async function snapshot() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "GHOST_GET_DOM" });
    if (!response) {
      setStatus("No response from tab.");
      return;
    }
    if (response.error) {
      setStatus(response.error);
      return;
    }
    setStatus(response.url || "proxied frame");
    const originalNode = $("original");
    const rewrittenNode = $("rewritten");
    originalNode.className = "";
    rewrittenNode.className = "";
    originalNode.textContent = response.original || "(empty)";
    rewrittenNode.textContent = response.rewritten || "(empty)";
    const kb = (s) =>
      s ? (s.length / 1000).toFixed(1) + " KB" : "0 KB";
    $("original-size").textContent = kb(response.original);
    $("rewritten-size").textContent = kb(response.rewritten);
  } catch (err) {
    setStatus("Error: " + err.message);
  }
}

async function loadRequests() {
  try {
    const { requests } = await chrome.runtime.sendMessage({
      type: "GHOST_GET_REQUESTS",
    });
    const tabId = chrome.devtools.inspectedWindow.tabId;
    allRequests = (requests || []).filter((r) => r.tabId === tabId).reverse();
    renderRequests();
  } catch (err) {
    $("request-count").textContent = "error";
  }
}

function renderRequests() {
  const list = $("request-list");
  const ours = requestFilter
    ? allRequests.filter(
        (r) =>
          r.cleanUrl.toLowerCase().includes(requestFilter) ||
          r.method.toLowerCase().includes(requestFilter)
      )
    : allRequests;
  $("request-count").textContent = ours.length + " proxied";
  list.innerHTML = "";
  if (ours.length === 0) {
    const empty = document.createElement("div");
    empty.className = "request-row";
    empty.textContent = requestFilter
      ? "No proxied requests match the filter."
      : "No proxied requests recorded in this tab yet.";
    empty.style.color = "#6f7680";
    list.appendChild(empty);
    return;
  }
  for (const r of ours) {
    const row = document.createElement("div");
    row.className = "request-row";
    const method = document.createElement("span");
    method.className = "method";
    method.textContent = r.method;
    const clean = document.createElement("span");
    clean.className = "clean";
    clean.textContent = r.cleanUrl;
    clean.title = r.cleanUrl + "\n\n" + r.rawUrl;
    const status = document.createElement("span");
    status.className = "status";
    status.textContent = r.status ? String(r.status) : "";
    const copy = document.createElement("button");
    copy.className = "row-action";
    copy.title = "Copy clean URL";
    copy.textContent = "copy";
    copy.addEventListener("click", () => {
      void navigator.clipboard.writeText(r.cleanUrl).catch(() => {});
    });
    row.append(method, clean, status, copy);
    list.appendChild(row);
  }
}

function exportHar() {
  const tabId = chrome.devtools.inspectedWindow.tabId;
  const ours = allRequests.filter((r) => r.tabId === tabId);
  const har = {
    log: {
      version: "1.2",
      creator: { name: "Flopy Ghost", version: "1.0.0" },
      entries: ours.map((r) => ({
        startedDateTime: new Date(r.started).toISOString(),
        time: 0,
        request: { method: r.method, url: r.cleanUrl, httpVersion: "HTTP/1.1", headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: -1 },
        response: { status: r.status || 0, statusText: "", httpVersion: "", headers: [], cookies: [], content: { size: 0, mimeType: "" }, redirectURL: "", headersSize: -1, bodySize: -1 },
        cache: {},
        timings: { send: 0, wait: 0, receive: 0 },
        _rawUrl: r.rawUrl,
        _proxy: true,
      })),
    },
  };
  const blob = new Blob([JSON.stringify(har, null, 2)], {
    type: "application/json",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "flopy-ghost.har";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function scheduleRefresh() {
  if (!autoRefresh) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    await Promise.all([snapshot(), loadRequests()]);
    scheduleRefresh();
  }, 2000);
}

$("refresh").addEventListener("click", () => {
  snapshot();
  loadRequests();
});

$("request-filter").addEventListener("input", (e) => {
  requestFilter = e.target.value.trim().toLowerCase();
  renderRequests();
});

$("export-har").addEventListener("click", exportHar);

$("clear-requests").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "GHOST_CLEAR_REQUESTS" });
  allRequests = [];
  renderRequests();
});

$("auto").addEventListener("click", (e) => {
  autoRefresh = !autoRefresh;
  e.target.classList.toggle("active", autoRefresh);
  if (autoRefresh) scheduleRefresh();
});

$("copy-original").addEventListener("click", async () => {
  const text = $("original").textContent;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // clipboard unavailable; fall back to selection
  }
});

$("translate-btn").addEventListener("click", async () => {
  const url = $("translate-input").value.trim();
  if (!url) return;
  const { cleanUrl } = await chrome.runtime.sendMessage({
    type: "GHOST_TRANSLATE",
    url,
  });
  $("translate-out").textContent = cleanUrl;
});
$("translate-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("translate-btn").click();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "GHOST_NEW_REQUESTS") {
    loadRequests();
  }
  return false;
});

chrome.devtools.panel.onShown.addListener(() => {
  snapshot();
  loadRequests();
  scheduleRefresh();
});
chrome.devtools.panel.onHidden.addListener(() => {
  if (autoRefresh) {
    clearTimeout(refreshTimer);
    autoRefresh = false;
    $("auto").classList.remove("active");
  }
});

snapshot();
loadRequests();
scheduleRefresh();