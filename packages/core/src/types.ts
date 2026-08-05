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
	/**
	 * Spoof the WebGPU surface: `GPUAdapter.limits` (maxBindGroups,
	 * maxComputeWorkgroupSize, ...) and `requestAdapterInfo()` vendor /
	 * architecture are replaced with a consistent per-session identity so
	 * shader-limit and adapter-info based fingerprinters can't read the real
	 * GPU. Also nudges `getShaderCompilationInfo` timing by wrapping the
	 * device creation path.
	 */
	spoofWebGpu: boolean;
	/**
	 * Spoof WebCodecs: `VideoEncoder.isConfigSupported`,
	 * `AudioEncoder.isConfigSupported`, `VideoDecoder.isConfigSupported` and
	 * `AudioDecoder.isConfigSupported` results get deterministic per-session
	 * noise, so hardware-acceleration probes (codec support matrices,
	 * encode/decode timing signatures) don't match the real device.
	 */
	spoofCodecs: boolean;
	/**
	 * Micro-timing normalization: `performance.now()` / `Date.now()` /
	 * `performance.timeOrigin` are shifted by a small, deterministic,
	 * slowly-drifting offset that mimics the proxy's own rewriting latency.
	 * Bots that measure execution timing to detect injected hooks (Kasada,
	 * Shape Security) can no longer observe the proxy's computational
	 * overhead in wall-clock deltas.
	 */
	normalizeTiming: boolean;
	/**
	 * Expose the `window.__scramjetDebug` bridge used by the Ghost DevTools
	 * companion extension: un-rewritten URL translation, rewritten-vs-original
	 * DOM snapshots. Purely a debugging aid; off by default.
	 */
	debugGhost: boolean;
	/**
	 * Visual DOM diffing / anti-anti-adblock. For elements matching the
	 * ad-container policy (`visibility.ts`), `getBoundingClientRect` /
	 * `getClientRects` are made to report a stable, in-viewport, non-zero
	 * layout box, and `IntersectionObserver` reports them as intersecting —
	 * so ad-block detectors that hide content on "zero-size / off-viewport"
	 * geometry conclusions are defeated. Anything not matching the policy is
	 * a pure passthrough; opt-in, off by default.
	 */
	spoofVisibility: boolean;
	/**
	 * Predictive pre-healing (zero-shot AST execution). Before JS is
	 * rewritten or executed, a lightweight heuristic scanner hunts for
	 * high-risk anti-iframe patterns (`window.top === window` identity
	 * checks, whole-line `debugger` statements) and rewrites them to the
	 * values the site would see as the top window, so scripts that would
	 * crash inside the proxied frame instead proceed. `document.referrer`
	 * reads are reported to the embedding app for contextual LLM patching;
	 * app-supplied patches are cached in IndexedDB keyed by site + snippet
	 * and re-applied on subsequent visits with zero LLM latency. Opt-in,
	 * off by default.
	 */
	preheal: boolean;
	/**
	 * Semantic UI reconstruction. When a *navigation* (document / iframe)
	 * answers with an API payload (JSON or GraphQL) instead of HTML, the
	 * controller serves a generated viewer page instead of raw JSON: the
	 * dataset is embedded, a lightweight htm+Preact runtime is inlined, and
	 * the page hook asks the embedding app for an LLM-generated, SWC-compiled
	 * TSX view (cached in IndexedDB keyed by a semantic hash of the payload).
	 * With no app / LLM available the page falls back to a built-in plain-DOM
	 * data viewer. Only affects document navigations; subresource API calls
	 * are left untouched. Opt-in, off by default.
	 */
	semanticUI: boolean;

	/**
	 * Real-Time Media Deepfakes (Audio/Video interception). When enabled, the
	 * page hook intercepts `navigator.mediaDevices.getUserMedia` and routes
	 * every captured track through an Insertable Streams pipeline
	 * (MediaStreamTrackProcessor -> transform -> MediaStreamTrackGenerator)
	 * before it reaches the page, so RTCPeerConnection.addTrack() and
	 * `<video>` sources receive the processed stream. The active filter
	 * preset is set at runtime by the embedding app over a message channel;
	 * with no preset the pipeline is a zero-effect passthrough. Off by
	 * default — video/audio processing only ever runs when someone turns this
	 * on and picks a preset.
	 */
	mediaDeepfake: boolean;

	/**
	 * Media Isolation mode. When enabled, document responses served by the
	 * controller carry `Cross-Origin-Opener-Policy: same-origin` and
	 * `Cross-Origin-Embedder-Policy: require-corp`, placing the proxied frame
	 * in a cross-origin-isolated context (SharedArrayBuffer, WASM threads and
	 * high-performance media DSP become available). This is the nesting
	 * prerequisite for a WASM-backed deepfake processor stage. Flag-gated
	 * because `require-corp` can break third-party subresources served without
	 * CORP headers on other sites. Off by default.
	 */
	mediaIsolation: boolean;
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
	/**
	 * Optional stable seed for the fingerprint-randomization PRNG. When set,
	 * every spoofed fingerprint surface (canvas, WebGL, audio, timezone,
	 * WebGPU, ...) derives from this seed instead of (frameId + pageUrl), so
	 * the same identity reproduces across reloads, tabs and devices. This is
	 * how "Personas"/Workspaces pin an identity.
	 */
	fingerprintSeed?: string;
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
