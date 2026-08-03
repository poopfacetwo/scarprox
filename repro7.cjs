const { chromium } = require("./node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.js");

(async () => {
	const browser = await chromium.launch({
		headless: true,
		executablePath: process.env.HOME + "/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome",
	});
	const page = await browser.newPage();
	const logs = [];
	page.on("console", (msg) => {
		if (msg.type() === "error" || msg.type() === "warning")
			logs.push(`[${msg.type()}:${msg.location().url.slice(0, 70)}] ${msg.text().slice(0, 220)}`);
	});
	page.on("pageerror", (err) => logs.push("[pageerror] " + String(err.stack || err).slice(0, 400)));
	page.on("requestfailed", (req) => {
		logs.push("[reqfail] " + req.url().slice(0, 120) + " :: " + req.failure()?.errorText);
	});

	await page.addInitScript(() => {
		if (location.hostname === "localhost") {
			localStorage.setItem(
				"dls-scramjet-demo-settings",
				JSON.stringify({
					transport: "libcurl",
					wispUrl: "ws://localhost:4142/",
					homeUrl: "https://google.com",
					maxRequests: 200,
				})
			);
		}
	});

	const site = process.argv[2] || "duckduckgo.com";
	await page.goto("http://localhost:4141/", { waitUntil: "domcontentloaded", timeout: 30000 });
	await page.waitForSelector("input#search", { timeout: 25000 }).catch(() => {});
	await page.waitForTimeout(3000);
	await page.fill("#search", site);
	await page.keyboard.press("Enter");
	await page.waitForTimeout(18000);

	const state = await page.evaluate(() => {
		const f = document.querySelector("iframe.tab-iframe");
		return {
			title: f?.contentDocument?.title ?? null,
			body: f?.contentDocument?.body?.innerText?.slice(0, 150) ?? "no-doc",
		};
	});
	console.log("STATE:", JSON.stringify(state));
	console.log("=== LOGS (" + logs.length + ") ===");
	for (const l of logs) console.log(l);
	await browser.close();
})().catch((e) => { console.error("FATAL:", e); process.exit(1); });
