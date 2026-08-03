const { chromium } = require("./node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.js");

(async () => {
	const browser = await chromium.launch({
		headless: true,
		executablePath: process.env.HOME + "/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome",
	});
	const page = await browser.newPage();
	await page.addInitScript(() => {
		localStorage.setItem(
			"dls-scramjet-demo-settings",
			JSON.stringify({
				transport: "libcurl",
				wispUrl: "ws://localhost:4142/",
				homeUrl: "https://google.com",
				maxRequests: 200,
			})
		);
	});
	await page.goto("http://localhost:4141/", { waitUntil: "domcontentloaded", timeout: 30000 });
	await page.waitForSelector("input#search", { timeout: 25000 }).catch(() => {});
	await page.waitForTimeout(3000);
	await page.fill("#search", "duckduckgo.com");
	await page.keyboard.press("Enter");
	await page.waitForTimeout(10000);

	const state = await page.evaluate(() => {
		const f = document.querySelector("iframe.tab-iframe");
		const win = f.contentWindow;
		const doc = f.contentDocument;
		return {
			frameName: f.getAttribute("name"),
			winName: win.name,
			// scramjet client symbol present?
			symbols: Object.getOwnPropertySymbols(win).map((s) => String(s)),
			// check if src getter is hooked: set a marker via native and read via getter
			scriptProtoSrcDesc: Object.getOwnPropertyDescriptor(
				win.HTMLScriptElement.prototype, "src"
			) ? "exists" : "missing",
			baseURI: doc.baseURI,
			scriptSrcs: [...doc.querySelectorAll("script")]
				.filter((s) => s.src)
				.slice(0, 6)
				.map((s) => s.src),
			hasScramjetAttr: [...doc.querySelectorAll("script")]
				.some((s) => s.hasAttribute("scramjet-injected")),
			docUrl: win.location.href,
		};
	});
	console.log(JSON.stringify(state, null, 1));
	await browser.close();
})().catch((e) => { console.error("FATAL:", e); process.exit(1); });
