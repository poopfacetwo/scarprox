// Emulate Content-Security-Policy by *relaxing* it rather than deleting it.
//
// The rewritten document runs under the proxy origin: its scripts arrive as
// inline injections and blob: workers, wrapped code is executed via
// eval/Function, and every subresource goes through the service worker on the
// proxy origin. A strict origin policy would break all of that, so we add the
// minimum set of sources the scramjet runtime needs while leaving the rest of
// the policy (the site's own intent) untouched. Directives that would
// fundamentally break proxying (sandbox, trusted-types, frame-ancestors
// blocking the hosting page) are dropped or pointed at the proxy origin.
//
// Pure module on purpose: unit-tested in tests/ci/csp.test.ts, so it must not
// import anything at runtime.
const CSP_DIRECTIVES_TO_DROP = new Set([
	"sandbox",
	"require-trusted-types-for",
	"trusted-types",
	"require-sri-for",
]);

export function rewriteCsp(policy: string, prefixOrigin: string): string {
	const directives: string[] = [];
	for (const rawDirective of policy.split(";")) {
		const trimmed = rawDirective.trim();
		if (!trimmed) continue;
		const parts = trimmed.split(/\s+/);
		const name = parts[0].toLowerCase();
		if (CSP_DIRECTIVES_TO_DROP.has(name)) continue;

		const sources = new Set(parts.slice(1));
		switch (name) {
			case "script-src":
			case "script-src-elem":
			case "script-src-attr":
				// injected bootstrap + inline scripts, wrapped code (eval),
				// blob workers, and data: payloads all come from the proxy
				sources.add("'unsafe-inline'");
				sources.add("'unsafe-eval'");
				sources.add("blob:");
				sources.add("data:");
				sources.add(prefixOrigin);
				break;
			case "default-src":
				sources.add("'unsafe-inline'");
				sources.add("'unsafe-eval'");
				sources.add("blob:");
				sources.add("data:");
				sources.add(prefixOrigin);
				break;
			case "style-src":
			case "style-src-elem":
			case "style-src-attr":
				// the rewriter injects inline <style> elements
				sources.add("'unsafe-inline'");
				sources.add(prefixOrigin);
				break;
			case "connect-src":
				// page → service worker requests land on the proxy origin
				sources.add(prefixOrigin);
				break;
			case "frame-src":
			case "child-src":
				sources.add(prefixOrigin);
				break;
			case "frame-ancestors":
				// the proxied site is embedded in the host page, which is
				// served from the proxy origin
				parts.splice(1);
				sources.clear();
				sources.add(prefixOrigin);
				break;
			case "worker-src":
				sources.add("blob:");
				sources.add("data:");
				sources.add(prefixOrigin);
				break;
			case "img-src":
			case "media-src":
			case "font-src":
			case "object-src":
				sources.add("blob:");
				sources.add("data:");
				break;
			default:
				break;
		}

		directives.push([name, ...sources].join(" "));
	}
	return directives.join("; ");
}
