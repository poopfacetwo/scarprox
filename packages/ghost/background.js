// Flopy Ghost background service worker.
//
// Two jobs:
//   1. Network translation: watch every web request and translate
//      Flopy-proxied URLs (`/~/sj/...`) into clean readable URLs so the
//      DevTools panel can show what the site *actually* loaded.
//   2. Bridge: relay "give me the DOM" messages from the DevTools panel to
//      the content script running inside the proxied frame, where the
//      `window.__scramjetDebug` bridge lives.

import { PROXY_PREFIX, unproxyUrl } from "./decode.js";

const MAX_REQUESTS = 500;

/** @type {Array<{id:string, tabId:number, cleanUrl:string, rawUrl:string, method:string, started:number, status?:number}>} */
let requestLog = [];

// Restore the log persisted to session storage on worker restart.
chrome.storage.session
  .get("ghostRequests")
  .then(({ ghostRequests }) => {
    if (Array.isArray(ghostRequests)) requestLog = ghostRequests;
  })
  .catch(() => {});

function notifyTab(tabId) {
  void chrome.runtime.sendMessage({ type: "GHOST_NEW_REQUESTS", tabId }).catch(() => {});
}

function updateBadge() {
  const count = requestLog.length;
  void chrome.action.setBadgeText({
    text: count > 0 ? String(count) : "",
  }).catch(() => {});
  void chrome.action
    .setBadgeBackgroundColor({ color: "#2b4a3d" })
    .catch(() => {});
}

function recordRequest(details) {
  if (!details.tabId || details.tabId < 0) return; // not a page request
  const clean = unproxyUrl(details.url);
  if (clean === details.url) return; // not a proxied request — ignore
  const entry = {
    id: String(details.requestId),
    tabId: details.tabId,
    cleanUrl: clean,
    rawUrl: details.url,
    method: details.method || "GET",
    started: details.timeStamp || Date.now(),
  };
  // De-dupe retries that carry the same requestId.
  const existing = requestLog.find((e) => e.id === entry.id);
  if (existing) {
    existing.method = entry.method;
    existing.rawUrl = entry.rawUrl;
    existing.cleanUrl = entry.cleanUrl;
  } else {
    requestLog.push(entry);
    if (requestLog.length > MAX_REQUESTS) requestLog.shift();
  }
  persist();
  updateBadge();
  notifyTab(details.tabId);
}

function recordStatus(details) {
  const entry = requestLog.find((e) => e.id === String(details.requestId));
  if (entry) {
    entry.status = details.statusCode;
    persist();
    notifyTab(details.tabId);
  }
}

function persist() {
  chrome.storage.session.set({ ghostRequests: requestLog }).catch(() => {});
}

chrome.webRequest.onBeforeRequest.addListener(
  recordRequest,
  { urls: ["<all_urls>"] },
  ["requestBody"]
);
chrome.webRequest.onCompleted.addListener(
  recordStatus,
  { urls: ["<all_urls>"] }
);
chrome.webRequest.onErrorOccurred.addListener(
  recordStatus,
  { urls: ["<all_urls>"] }
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "GHOST_GET_REQUESTS") {
    sendResponse({ requests: requestLog });
    return false;
  }
  if (message?.type === "GHOST_CLEAR_REQUESTS") {
    requestLog.length = 0;
    persist();
    updateBadge();
    sendResponse({ count: 0 });
    return false;
  }
  if (message?.type === "GHOST_TRANSLATE") {
    sendResponse({ cleanUrl: unproxyUrl(message.url) });
    return false;
  }
  if (message?.type === "GHOST_GET_DOM") {
    // Ask every content script in the tab for the debug bridge. The panel
    // picks the response that actually carries data (the proxied frame).
    const tabId = message.tabId;
    const query = { type: "GHOST_DEBUG_SNAPSHOT" };
    chrome.tabs
      .sendMessage(tabId, query)
      .then((response) => sendResponse(response))
      .catch(() =>
        sendResponse({ error: "No proxied frame responded in this tab." })
      );
    return true; // async response
  }
  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  console.log(
    `Flopy Ghost installed — watching for ${PROXY_PREFIX} proxied requests.`
  );
});
