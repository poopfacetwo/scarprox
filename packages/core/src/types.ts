/**
 * Version information for the current Scramjet build.
 * Contains both the semantic version string and the git commit hash for build identification.
 */
export interface ScramjetVersionInfo {
	/** The semantic version */
	version: string;
	/** The git commit hash that this build was created from */
	build: string;
	/** The date of the build */
	date: string;
}

/**
 * Scramjet Feature Flags, configured at build time
 */
export type ScramjetFlags = {
	syncxhr: boolean;
	disableComputedWrap: boolean;
	rewriterLogs: boolean;
	captureErrors: boolean;
	cleanErrors: boolean;
	scramitize: boolean;
	sourcemaps: boolean;
	destructureRewrites: boolean;
	allowInvalidJs: boolean;
	allowFailedIntercepts: boolean;
	debugTrampolines: boolean;
	debugSourceURL: boolean;
	encapsulateWorkers: boolean;
	/** Replace WebRTC's ICE candidate flow so local IPs are never exposed. */
	blockWebRTC: boolean;
	/** Reject `data:` / `javascript:` URLs in navigation-adjacent APIs. */
	blockDataUrls: boolean;
	/** Report spoofed navigator.hardwareConcurrency / deviceMemory values. */
	spoofHardware: boolean;
	/**
	 * Randomize fingerprinting surfaces: canvas (getImageData / toDataURL),
	 * WebGL (vendor / renderer / readPixels), audio (sampleRate), timezone
	 * (getTimezoneOffset / Intl timeZone) and screen dimensions.
	 */
	spoofFingerprint: boolean;
	/**
	 * Make the page's input events look human: micro-jitter on real
	 * mousemove coordinates and a short synthesized "drift" before clicks
	 * that arrive without any preceding movement. Defeats detectors that
	 * flag click-without-move / perfectly-straight pointer paths.
	 */
	spoofBehavior: boolean;
};

/**
 * Preset security posture. Each level maps to a set of sensible default flags
 * (see `flagsForSecurityLevel` in shared/security.ts); individual flags can
 * still be overridden per-site via `siteFlags`.
 *
 * - "strict":    maximum privacy. blocks WebRTC local-IP leaks and data: URLs.
 * - "balanced":  privacy for the big leaks (WebRTC), allows data: URLs.
 * - "permissive": minimal interception, maximum site compatibility.
 */
export type SecurityLevel = "strict" | "balanced" | "permissive";

export interface ScramjetConfig {
	globals: {
		wrapfn: string;
		wrappropertybase: string;
		wrappropertyfn: string;
		cleanrestfn: string;
		importfn: string;
		rewritefn: string;
		metafn: string;
		wrappostmessagefn: string;
		pushsourcemapfn: string;
		trysetfn: string;
		templocid: string;
		tempunusedid: string;
	};
	flags: ScramjetFlags;
	siteFlags: Record<string, Partial<ScramjetFlags>>;
	maskedfiles: string[];
	/** Security posture; selects default values for the security-related flags. */
	securityLevel: SecurityLevel;
	/**
	 * Name of the active Browser Profile (see BROWSER_PROFILES in fetch). When
	 * set, Client Hints (Sec-CH-UA*), spoofed timezone/screen/WebGL/language
	 * and the outbound User-Agent all derive from one consistent identity
	 * instead of the per-session random defaults.
	 */
	browserProfile?: string;
}

/**
 * The config for Scramjet initialization.
 */
export interface ScramjetInitConfig
	extends Omit<ScramjetConfig, "codec" | "flags"> {
	flags: Partial<ScramjetFlags>;
	codec: {
		encode: (url: string) => string;
		decode: (url: string) => string;
	};
}

//eslint-disable-next-line
export type AnyFunction = Function;
