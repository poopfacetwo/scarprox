import http from "node:http";
import { createGzip, createBrotliCompress } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
const EPOXY_DIR = "/workspaces/Flopy/node_modules/.pnpm/@mercuryworkshop+epoxy-transport@3.0.1/node_modules/@mercuryworkshop/epoxy-transport/dist";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import { chromium } from "playwright";

const WISP_PORT = 4599;
const ORIGIN_PORT = 4598;
const PAGE_PORT = 4597;
const LIB_DIR = "/workspaces/Flopy/node_modules/.pnpm/@mercuryworkshop+libcurl-transport@2.0.5/node_modules/@mercuryworkshop/libcurl-transport/dist";

const origin = http.createServer((req, res) => {
	const ae = req.headers["accept-encoding"] || "";
	if (req.url === "/gzip" && ae.includes("gzip")) {
		res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/html; charset=utf-8" });
		const gz = createGzip();
		gz.pipe(res);
		gz.end("<html><body>gzipped body</body></html>");
		return;
	}
	if (req.url === "/br" && ae.includes("br")) {
		res.writeHead(200, { "content-encoding": "br", "content-type": "text/html; charset=utf-8" });
		const gz = createBrotliCompress();
		gz.pipe(res);
		gz.end("<html><body>brotli body</body></html>");
		return;
	}
	res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
	res.end("<html><body>" + (req.url || "") + " body</body></html>");
});
origin.listen(ORIGIN_PORT, () => console.log("origin on", ORIGIN_PORT));

const wispServer = http.createServer((req, res) => {
	res.writeHead(200);
	res.end("wisp");
});
wisp.options.allow_private_ips = true;
wisp.options.allow_loopback_ips = true;
wispServer.on("upgrade", (req, socket, head) => {
	wisp.routeRequest(req, socket, head);
});
wispServer.listen(WISP_PORT, () => console.log("wisp on", WISP_PORT));

const pageApp = http.createServer((req, res) => {
	if (req.url === "/sw.js") {
		res.writeHead(200, { "content-type": "application/javascript" });
		res.end(`self.addEventListener("fetch", (e) => {
			if (new URL(e.request.url).pathname === "/nav") {
				e.respondWith(new Response("plaintext-not-gzip", {
					headers: [["content-encoding", "gzip"], ["content-type", "text/html"]],
				}));
			}
		});
		self.addEventListener("install", () => self.skipWaiting());
		self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
		self.addEventListener("message", (e) => {
			if (e.data && e.data.port) { e.data.port.postMessage("go"); }
		});`);
		return;
	}
	for (const [prefix, dir] of [["/libcurl/", LIB_DIR], ["/epoxy/", EPOXY_DIR]]) {
		if (req.url.startsWith(prefix)) {
			const file = path.join(dir, path.basename(req.url));
			res.writeHead(200, { "content-type": "application/javascript" });
			fs.createReadStream(file).pipe(res);
			return;
		}
	}
	res.writeHead(200, { "content-type": "text/html" });
	res.end(`<!doctype html><html><body>
	<script src="/libcurl/index.js"></script><script src="/epoxy/index.js"></script><script>
	(async () => {
		await navigator.serviceWorker.register("/sw.js");
		await new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
		await new Promise((r) => setTimeout(r, 200));
		const out = [];
		const client = new window.LibcurlTransport.LibcurlClient({ wisp: "ws://localhost:${WISP_PORT}/" });
		await client.init();
		for (const path of ["/plain", "/gzip", "/br"]) {
			const resp = await client.request(new URL("http://localhost:${ORIGIN_PORT}" + path), "GET", null, [["accept-encoding", "gzip, deflate, br, zstd"]], undefined);
			const headers = new Headers(resp.headers);
			const buf = await resp.body.getReader().read();
			const bytes = new Uint8Array(buf.value);
			const text = new TextDecoder().decode(bytes);
			out.push({
				path,
				contentEncoding: headers.get("content-encoding"),
				firstBytes: Array.from(bytes.slice(0, 40)).join(","),
				textPreview: text.slice(0, 80),
				length: bytes.length,
			});
		}
		await new Promise((resolve, reject) => {
			const frame = document.createElement("iframe");
			frame.onload = () => {
				setTimeout(() => {
					try {
						const d = frame.contentDocument;
						out.push({ path: "sw-served-gzip-iframe", body: d ? d.body.textContent : "NO ACCESS", html: d ? d.documentElement.outerHTML.slice(0, 100) : "" });
					} catch (err) {
						out.push({ path: "sw-served-gzip-iframe", body: "THREW: " + err });
					}
					resolve();
				}, 200);
			};
			frame.onerror = () => { out.push({ path: "sw-served-gzip-iframe", body: "LOAD ERROR" }); resolve(); };
			frame.src = "/nav";
			document.body.appendChild(frame);
			setTimeout(reject, 8000);
		});
		window.__results = out;
		document.title = "DONE";
	})().catch(e => { window.__error = String(e && e.stack || e); document.title = "ERR"; });
	</script></body></html>`);
});
pageApp.listen(PAGE_PORT, () => console.log("page on", PAGE_PORT));

const browser = await chromium.launch({
	executablePath: "/home/codespace/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome",
	headless: true,
});
const page = await browser.newPage();
await page.goto(`http://localhost:${PAGE_PORT}/`);
await page.waitForFunction(() => document.title === "DONE" || document.title === "ERR", null, { timeout: 30000 });
console.log("---RESULTS---");
console.log(JSON.stringify(await page.evaluate(() => ({ results: window.__results, error: window.__error })), null, 2));
await browser.close();
process.exit(0);
