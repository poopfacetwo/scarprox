const { chromium } = require("./node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.js");

(async () => {
	const browser = await chromium.launch({
		headless: true,
		executablePath: process.env.HOME + "/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome",
	});
	const page = await browser.newPage();
	const logs = [];
	page.on("pageerror", (err) => logs.push("[pageerror] " + String(err.stack || err).slice(0, 900)));
	page.on("console", (msg) => {
		if (msg.type() === "error") logs.push("[console:" + msg.location().url.slice(0, 100) + "] " + msg.text().slice(0, 250));
	});
	page.on("frameattached", (frame) => {
		frame.on("pageerror", (err) => {
			logs.push("[frame:" + frame.url().slice(0, 110) + "] pageerror: " + String(err).slice(0, 250));
		});
	});
	if (page.on && typeof page.on === "function" && page.listenerCount) {
		try { page.on("weberror", (e) => logs.push("[weberror " + (e.error && e.error.stack ? e.error.stack.split("\n").slice(0, 6).join(" | ") : e.error) + "]")); } catch {}
	}
	for (const frame of page.frames()) {
		frame.on("pageerror", (err) => {
			logs.push("[frame:" + frame.url().slice(0, 110) + "] pageerror: " + String(err).slice(0, 250));
		});
	}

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
		} else {
			// runs inside the proxied iframe BEFORE scramjet hooks
			const orig = window.URL;
			const failures = (window.__urlFailures = []);
			window.__originAtBoot = window.location.origin;
			window.URL = new Proxy(orig, {
				construct(target, args) {
					try {
						return new target(...args);
					} catch (e) {
						failures.push(String(args[0]) + " || base:" + String(args[1]));
						throw e;
					}
				},
				apply(target, thisArg, args) {
					try {
						return Reflect.apply(target, thisArg, args);
					} catch (e) {
						failures.push("call:" + String(args[0]) + " || base:" + String(args[1]));
						throw e;
					}
				},
				get(target, key) {
					const v = Reflect.get(target, key);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
		}
	});

	await page.goto("http://localhost:4141/", { waitUntil: "domcontentloaded", timeout: 30000 });
	await page.waitForSelector("input#search", { timeout: 25000 }).catch(() => {});
	await page.waitForTimeout(3000);
	await page.fill("#search", "duckduckgo.com");
	await page.keyboard.press("Enter");
	await page.waitForTimeout(10000);

	const state = await page.evaluate(() => {
		const f = document.querySelector("iframe.tab-iframe");
		return {
			urlFailures: f.contentWindow.__urlFailures || [],
			originAtBoot: f.contentWindow.__originAtBoot,
			locOrigin: f.contentWindow.location.origin,
			locHref: f.contentWindow.location.href.slice(0, 110),
			body: f?.contentDocument?.body?.innerText?.slice(0, 120),
		};
	});
	console.log(JSON.stringify(state, null, 1));
	console.log("=== ERROR LOGS ===");
	for (const l of logs) console.log(l);
	await browser.close();
})().catch((e) => { console.error("FATAL:", e); process.exit(1); });
