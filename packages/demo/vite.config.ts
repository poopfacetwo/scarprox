import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { viteStaticCopy } from "vite-plugin-static-copy";

export default {
	plugins: [
		{
			name: "scramjet-sw-version",
			configureServer(server) {
				// The browser only re-executes a service worker's importScripts
				// when the *main* SW script changes. The demo's sw.js wrapper
				// is otherwise static, so controller.sw.js updates would never
				// reach the browser. Stamp the wrapper with a per-boot version
				// (bumping the importScripts query string) so every `pnpm dev`
				// start forces the browser to reinstall the SW with fresh code.
				const swPath = fileURLToPath(
					new URL("./public/sw.js", import.meta.url)
				);
				const version = String(Date.now());
				server.middlewares.use((req, res, next) => {
					const url = (req.url ?? "").split("?")[0];
					if (url !== "/sw.js") return next();
					res.setHeader("Content-Type", "application/javascript");
					res.setHeader("Cache-Control", "no-cache, no-store");
					res.end(
						readFileSync(swPath, "utf8").replaceAll(
							"__SCRAMJET_SW_VERSION__",
							version
						)
					);
				});
			},
		},
		viteStaticCopy({
			structured: false,
			targets: [
				{
					src: "node_modules/@mercuryworkshop/scramjet/dist/*",
					dest: "scramjet",
				},
				{
					src: "node_modules/@mercuryworkshop/scramjet-controller/dist/*",
					dest: "controller",
				},
			],
			watch: {
				reloadPageOnChange: true,
			}
		}),
	],
	// The demo page and the bootstrap/wisp server run on different origins in
	// dev (:4141 vs :4142). The "Network Boss" panel and HTTP/3 check fetch()
	// these paths relative to the page origin — proxy them onto the bootstrap
	// server so the requests actually resolve instead of hitting Vite's SPA
	// fallback (which serves HTML and breaks JSON.parse).
	server: {
		proxy: {
			"/impersonate": {
				target: `http://localhost:${process.env.WISP_PORT || 4142}`,
				changeOrigin: true,
			},
			"/metrics": {
				target: `http://localhost:${process.env.WISP_PORT || 4142}`,
				changeOrigin: true,
			},
			"/.well-known": {
				target: `http://localhost:${process.env.WISP_PORT || 4142}`,
				changeOrigin: true,
			},
		},
	},
};
