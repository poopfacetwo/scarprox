// Shared URL-translation helpers for the Flopy Ghost extension.
// Loaded as an ES module by background.js, devtools and the popup.

export const PROXY_PREFIX = "/~/sj/";

const SJ_PARAM = /^sj\$[a-z]+/i;

/**
 * True when the URL path is a Flopy-proxied URL.
 * @param {string} url
 */
export function isProxyUrl(url) {
  try {
    const u = new URL(url, location?.origin || "https://local.invalid");
    return u.pathname.startsWith(PROXY_PREFIX);
  } catch {
    return false;
  }
}

/**
 * Translate a Flopy-proxied URL back to the clean site URL.
 * `/~/sj/<controllerId>/<frameId>/https%3A%2F%2F...` -> `https://...`
 * @param {string} url
 * @returns {string} the un-proxied URL, or the input unchanged when it isn't
 *   a proxy URL.
 */
export function unproxyUrl(url) {
  if (typeof url !== "string") return String(url ?? "");
  let parsed;
  try {
    parsed = new URL(url, location?.origin || "https://local.invalid");
  } catch {
    return url;
  }
  if (!parsed.pathname.startsWith(PROXY_PREFIX)) return url;
  const encoded = parsed.pathname.slice(PROXY_PREFIX.length);
  // The controller id and frame id are the first two path segments; the rest
  // is the encodeURIComponent'd real URL (possibly with a trailing hash).
  const sep = encoded.indexOf("/");
  let rest = sep === -1 ? encoded : encoded.slice(sep + 1);
  let clean;
  try {
    clean = decodeURIComponent(rest);
  } catch {
    // broken/partial encoding; return best-effort
    try {
      clean = decodeURIComponent(rest.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
    } catch {
      return url;
    }
  }
  try {
    const out = new URL(clean);
    // Strip proxy metadata query params (?sj$io=..., ?sj$samesite=1 ...).
    for (const key of [...out.searchParams.keys()]) {
      if (SJ_PARAM.test(key)) out.searchParams.delete(key);
    }
    // Keep any real fragment; proxy frames can carry a trailing #hash.
    const frag = parsed.hash;
    return out.origin === "null" ? clean + frag : out.toString() + frag;
  } catch {
    return clean;
  }
}