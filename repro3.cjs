const { chromium } = require("./node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.js");

(async () => {
	const browser = await chromium.launch({
		headless: true,
		executablePath: process.env.HOME + "/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome",
	});
	const page = await browser.newPage();
	const logs = [];
	page.on("console", (msg) => {
		logs.push(`[${msg.type()}] ${msg.text().slice(0, 300)}`);
	});
	page.on("pageerror", (err) => logs.push(`[pageerror] ${String(err).slice(0, 400)}`));

	await page.addInitScript(() => {
		localStorage.setItem(
			"dls-scramjet-demo-settings",
			JSON.stringify({
				transport: "libcurl",
				wispUrl: "ws://localhost:4142/",
				homeUrl: "https://google.com",
				maxRequests: 200,
				history: ["https://duckduckgo.com/"],
				bookmarks: [{ url: "https://google.com", title: "Google" }],
			})
		);
	});

	const site = process.argv[2] || "duckduckgo.com";
	await page.goto("http://localhost:4141/", { waitUntil: "domcontentloaded", timeout: 30000 });
	await page.waitForSelector("input#search", { timeout: 25000 }).catch(() => {});
	await page.waitForTimeout(3000);

	await page.fill("#search", site);
	await page.keyboard.press("Enter");
	await page.waitForTimeout(15000);

	const state = await page.evaluate(() => {
		const f = document.querySelector("iframe.tab-iframe");
		return {
			bodyText: f?.contentDocument?.body?.innerText?.slice(0, 200) ?? "no-doc",
			title: f?.contentDocument?.title ?? null,
			iframeSrc: f?.src?.slice(0, 120) ?? null,
			scriptCount: f?.contentDocument?.querySelectorAll("script").length ?? -1,
		};
	});
	console.log("STATE:", JSON.stringify(state, null, 1));
	console.log("=== LOGS ===");
	for (const l of logs) console.log(l);
	await browser.close();
})().catch((e) => { console.error("FATAL:", e); process.exit(1); });
