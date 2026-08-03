const { chromium } = require("./node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.js");

(async () => {
	const browser = await chromium.launch({
		headless: true,
		executablePath: process.env.HOME + "/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome",
	});
	const page = await browser.newPage();
	const logs = [];

	await page.addInitScript(() => {
		if (location.hostname === "localhost" && location.port === "4141") {
			localStorage.setItem(
				"dls-scramjet-demo-settings",
				JSON.stringify({
					transport: "libcurl",
					wispUrl: "ws://localhost:4142/",
					homeUrl: "https://google.com",
					maxRequests: 200,
				})
			);
			// instrument the demo page's URL constructor
			const orig = window.URL;
			window.__demoUrlFails = [];
			window.URL = new Proxy(orig, {
				construct(target, args) {
					try {
						return new target(...args);
					} catch (e) {
						window.__demoUrlFails.push(String(args[0]) + " || base:" + String(args[1]));
						throw e;
					}
				},
				apply(target, thisArg, args) {
					return Reflect.apply(target, thisArg, args);
				},
				get(target, key) {
					const v = Reflect.get(target, key);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
		}
	});

	page.on("pageerror", (err) => logs.push("[pageerror] " + String(err.stack || err).slice(0, 500)));

	await page.goto("http://localhost:4141/", { waitUntil: "domcontentloaded", timeout: 30000 });
	await page.waitForSelector("input#search", { timeout: 25000 }).catch(() => {});
	await page.waitForTimeout(3000);
	await page.fill("#search", "duckduckgo.com");
	await page.keyboard.press("Enter");
	await page.waitForTimeout(10000);

	const fails = await page.evaluate(() => window.__demoUrlFails || []);
	console.log("DEMO URL FAILS:", JSON.stringify(fails, null, 1));
	console.log("=== LOGS ===");
	for (const l of logs) console.log(l);
	await browser.close();
})().catch((e) => { console.error("FATAL:", e); process.exit(1); });
