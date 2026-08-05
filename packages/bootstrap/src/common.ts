export const REGISTRY_URL = "https://registry.npmjs.org/";
export const SCRAMJET_PACKAGE_NAME = "@mercuryworkshop/scramjet";

export const SCRAMJET_CONTROLLER_PACKAGE_NAME =
	"@mercuryworkshop/scramjet-controller";
export const SCRAMJET_CONTROLLER_PINNED_MAJOR_VERSION = "0";

export const SCRAMJET_UTILS_PACKAGE_NAME = "@mercuryworkshop/scramjet-utils";
export const SCRAMJET_UTILS_PINNED_MAJOR_VERSION = "0";

export const EPOXY_TRANSPORT_PACKAGE_NAME = "@mercuryworkshop/epoxy-transport";
export const EPOXY_TRANSPORT_PINNED_MAJOR_VERSION = "3";

export const LIBCURL_TRANSPORT_PACKAGE_NAME =
	"@mercuryworkshop/libcurl-transport";
export const LIBCURL_TRANSPORT_PINNED_MAJOR_VERSION = "2";

export type TransportOptions = "epoxy" | "libcurl" | "bare" | "auto" | "webtransport" | "impersonate-wasm";

export type ProxyGeoTag = string;

export type ProxyConfig = {
	host: string;
	port: number;
	protocol?: "socks5" | "http";
	username?: string;
	password?: string;
	region: ProxyGeoTag;
	weight?: number;
};

export type GeoRoutingRule = {
	region: ProxyGeoTag;
	domains?: string[];
	fallback?: boolean;
};

export type ProxyPoolConfig = {
	proxies: ProxyConfig[];
	routing: GeoRoutingRule[];
	defaultRegion?: ProxyGeoTag;
	rotateOnRequest?: boolean;
	healthCheckInterval?: number;
};

export type BootstrapOptions = {
	transport: TransportOptions;
	swPath: string;

	wispPath: string;
	/**
	 * Optional shared secret required on every Wisp connection. When set, the
	 * server rejects upgrades that don't carry `?token=<secret>` (appended by
	 * the bootstrap client automatically), so only pages served by this
	 * proxy can use the tunnel.
	 */
	wispToken?: string;

	scramjetBundlePath: string;
	scramjetWasmPath: string;
	scramjetUtilsBundlePath: string;

	epoxyClientPath: string;
	libcurlClientPath: string;
	bareClientPath: string;
	scramjetControllerApiPath: string;
	scramjetControllerInjectPath: string;
	scramjetControllerSwPath: string;

	bootstrapApiPath: string;
	bootstrapInitPath: string;

	scramjetVersionPin?: string;
	scramjetControllerVersionPin?: string;
	scramjetUtilsVersionPin?: string;
	epoxyTransportVersionPin?: string;
	libcurlTransportVersionPin?: string;
	bareTransportVersionPin?: string;

	proxyPool?: ProxyPoolConfig;
};

export const defaultConfig: Partial<BootstrapOptions> = {	transport: "libcurl",
	swPath: "/sw.js",
	wispPath: "/wisp/",

	epoxyClientPath: "/clients/epoxy-client.js",
	libcurlClientPath: "/clients/libcurl-client.js",
	bareClientPath: "/clients/bare-client.js",
	bootstrapInitPath: "/bootstrap-init.js",

	scramjetControllerApiPath: "/controller/controller.api.js",
	scramjetControllerInjectPath: "/controller/controller.inject.js",
	scramjetControllerSwPath: "/controller/controller.sw.js",
	scramjetBundlePath: "/scram/scramjet.js",
	scramjetWasmPath: "/scram/scramjet.wasm",
	scramjetUtilsBundlePath: "/scram/scramjet-utils.js",
};

/**
 * Constant-time comparison for the Wisp auth token: true when `url` carries
 * `?token=<expected>` (or when no token is configured). Used on the server
 * side to gate Wisp upgrades.
 */
export function wispTokenMatches(
	url: string | undefined,
	expected: string | undefined
): boolean {
	if (!expected) return true;
	if (!url) return false;
	const provided = new URL(url, "http://localhost").searchParams.get("token");
	if (!provided || provided.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < expected.length; i++) {
		diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
	}
	return diff === 0;
}

/** Append the auth token to a wisp URL (used by the bootstrap client). */
export function wispUrlWithToken(
	url: string,
	token: string | undefined
): string {
	if (!token) return url;
	return url + (url.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(token);
}
