const { chromium } = require("./node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.js");

(async () => {
	const browser = await chromium.launch({
		headless: true,
		executablePath: process.env.HOME + "/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome",
	});
	const page = await browser.newPage();
	const errors = [];
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(msg.text().slice(0, 200));
	});
	page.on("pageerror", (err) => errors.push("PAGEERROR: " + String(err).slice(0, 300)));
	page.on("requestfailed", (req) => {
		errors.push("REQFAIL: " + req.url().slice(0, 140) + " :: " + req.failure()?.errorText);
	});

	// seed localStorage BEFORE the app boots (addInitScript)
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

	await page.goto("http://localhost:4141/", { waitUntil: "domcontentloaded", timeout: 30000 });
	await page.waitForSelector("input#search", { timeout: 25000 }).catch(() => {});
	await page.waitForTimeout(4000);

	console.log("STATE1:", JSON.stringify({
		omnibox: await page.inputValue("#search").catch(() => "no-input"),
		tabs: await page.$$eval(".tab-item", (els) => els.map((e) => e.textContent)),
		activeTab: await page.$eval(".tab-item.active", (e) => e.textContent).catch(() => null),
		bookmarksBar: await page.$$eval(".bookmark-item", (els) => els.map((e) => e.textContent)),
		bodyText: (await page.evaluate(() => document.body.innerText)).slice(0, 120),
	}, null, 1));

	// --- navigate ---
	await page.fill("#search", "duckduckgo.com");
	await page.keyboard.press("Enter");
	await page.waitForTimeout(9000);

	const afterNav = await page.evaluate(() => {
		const f = document.querySelector("iframe.tab-iframe");
		return {
			omnibox: document.getElementById("search").value,
			activeTab: document.querySelector(".tab-item.active")?.textContent ?? null,
			tabCount: document.querySelectorAll(".tab-item").length,
			iframeDisplay: f ? getComputedStyle(f).display : "no-frame",
			iframeSrc: f?.src?.slice(0, 90) ?? null,
			docTitle: f?.contentDocument?.title ?? null,
		};
	});
	console.log("AFTER NAV:", JSON.stringify(afterNav, null, 1));

	// --- bookmark ---
	await page.click(".bookmark-btn").catch((e) => console.log("star err:", String(e).slice(0, 80)));
	await page.waitForTimeout(2000);
	console.log("AFTER STAR:", JSON.stringify(await page.evaluate(() => {
		const b = JSON.parse(localStorage.getItem("dls-scramjet-demo-settings") || "{}");
		return {
			bookmarks: b.bookmarks,
			bar: [...document.querySelectorAll(".bookmark-item")].map((e) => e.textContent),
			starActive: document.querySelector(".bookmark-btn")?.className,
		};
	}), null, 1));

	// --- new tab (Ctrl+T) ---
	await page.keyboard.press("Control+t");
	await page.waitForTimeout(1500);
	console.log("AFTER NEW TAB:", JSON.stringify(await page.evaluate(() => ({
		omnibox: document.getElementById("search").value,
		focused: document.activeElement === document.getElementById("search"),
		tabCount: document.querySelectorAll(".tab-item").length,
		activeTab: document.querySelector(".tab-item.active")?.textContent ?? null,
	}), null, 1)));

	console.log("ERRORS:", JSON.stringify(errors.slice(0, 25), null, 1));
	await browser.close();
})().catch((e) => { console.error("FATAL:", e); process.exit(1); });
