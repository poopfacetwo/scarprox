import { ScramjetConfig, ScramjetFlags, SecurityLevel } from "@/types";

/**
 * Default flag overrides for each security level. Individual flags listed here
 * can still be overridden per-site through `siteFlags`, and anything set
 * explicitly in `config.flags` wins over these defaults (see
 * `flagEnabled`).
 */
const LEVEL_FLAGS: Record<SecurityLevel, Partial<ScramjetFlags>> = {
	// Maximum privacy: no WebRTC local-IP leaks, no data:/javascript: URLs.
	strict: {
		blockWebRTC: true,
		blockDataUrls: true,
		spoofHardware: true,
		spoofFingerprint: true,
		spoofBehavior: true,
		spoofWebGpu: true,
		spoofCodecs: true,
	},
	// Privacy for the big leaks, keep compatibility for the rest.
	balanced: {
		blockWebRTC: true,
		blockDataUrls: false,
		spoofHardware: true,
		spoofFingerprint: true,
		spoofBehavior: true,
		spoofWebGpu: true,
		spoofCodecs: true,
	},
	// Minimal interception: only what's needed to proxy at all.
	permissive: {
		blockWebRTC: false,
		blockDataUrls: false,
		spoofHardware: false,
		spoofFingerprint: false,
		spoofBehavior: false,
		spoofWebGpu: false,
		spoofCodecs: false,
	},
};

export function flagsForSecurityLevel(
	level: SecurityLevel
): Partial<ScramjetFlags> {
	return LEVEL_FLAGS[level] ?? LEVEL_FLAGS.balanced;
}

export function normalizeSecurityLevel(level: unknown): SecurityLevel {
	return level === "strict" || level === "permissive" ? level : "balanced";
}

/**
 * Effective value of a security-related flag: an explicit `config.flags`
 * value wins, otherwise the value implied by the configured security level
 * (optionally narrowed by siteFlags).
 */
export function securityFlagEnabled(
	flag:
		| "blockWebRTC"
		| "blockDataUrls"
		| "spoofHardware"
		| "spoofFingerprint"
		| "spoofBehavior"
		| "spoofWebGpu"
		| "spoofCodecs",
	config: ScramjetConfig,
	url: URL
): boolean {
	const levelValue = LEVEL_FLAGS[normalizeSecurityLevel(config.securityLevel)]?.[
		flag
	];
	for (const regex in config.siteFlags) {
		const partialflags = config.siteFlags[regex];
		if (new RegExp(regex).test(url.href) && flag in partialflags) {
			return partialflags[flag] ?? levelValue ?? false;
		}
	}
	return levelValue ?? false;
}
