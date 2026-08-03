import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createGzip } from "node:zlib";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import { chromium } from "playwright";

const WISP_PORT = 4599;
const ORIGIN_PORT = 4598;
const PAGE_PORT = 4597;
const LIB_DIR = "/workspaces/Flopy/node_modules/.pnpm/@mercuryworkshop+libcurl-transport@2.0.5/node_modules/@mercuryworkshop/libcurl-transport/dist";

const origin = http.createServer((req, res) => {
	if (req.url === "/gzip" && req.headers["accept-encoding"]?.includes("gzip")) {
		console.log("origin /gzip: got accept-encoding:", req.headers["accept-encoding"]);
		res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/html; charset=utf-8" });
		const gz = createGzip();
		gz.pipe(res);
		gz.end("<html><body>gzipped body</body></html>");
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
	if (req.url.startsWith("/libcurl/")) {
		const file = path.join(LIB_DIR, path.basename(req.url));
		res.writeHead(200, { "content-type": "application/javascript" });
		fs.createReadStream(file).pipe(res);
		return;
	}
	res.writeHead(200, { "content-type": "text/html" });
	res.end(`<!doctype html><html><body><script src="/libcurl/index.js"></script><script>
	(async () => {
		const out = [];
		const LibcurlClient = window.LibcurlTransport.LibcurlClient;
		const client = new LibcurlClient({ wisp: "ws://localhost:${WISP_PORT}/" });
		for (const path of ["/plain", "/gzip"]) {
			const resp = await client.fetch("http://localhost:${ORIGIN_PORT}" + path, {
				headers: [["accept-encoding", "gzip, deflate, br, zstd"]],
			});
			const buf = await resp.arrayBuffer();
			const bytes = new Uint8Array(buf);
			const text = new TextDecoder().decode(bytes);
			out.push({
				path,
				contentEncoding: resp.headers.get("content-encoding"),
				firstBytes: Array.from(bytes.slice(0, 40)).join(","),
				textPreview: text.slice(0, 80),
				length: bytes.length,
			});
		}
		window.__results = out;
		document.title = "DONE";
	})().catch(e => { window.__error = String(e && e.stack || e); document.title = "ERR"; });
	</script></body></html>`);
});
pageApp.listen(PAGE_PORT, () => console.log("page on", PAGE_PORT));

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(`http://localhost:${PAGE_PORT}/`);
await page.waitForFunction(() => document.title === "DONE" || document.title === "ERR", null, { timeout: 20000 });
console.log("---RESULTS---");
console.log(JSON.stringify(await page.evaluate(() => ({ results: window.__results, error: window.__error })), null, 2));
await browser.close();
process.exit(0);
