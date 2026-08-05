const { chromium } = require("./node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.js");

(async () => {
	const browser = await chromium.launch({ headless: true, executablePath: process.env.HOME + "/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome" });
	const page = await browser.newPage();
	const errors = [];
	page.on("console", (msg) => {
		const text = msg.text();
		if (msg.type() === "error") errors.push(text.slice(0, 300));
	});
	page.on("pageerror", (err) => errors.push("PAGEERROR: " + String(err).slice(0, 300)));

	await page.goto("http://localhost:4141/", { waitUntil: "domcontentloaded", timeout: 30000 });
	await page.waitForTimeout(6000);

	// wait for the interstitial to close / browser to appear
	await page.waitForSelector("input#search", { timeout: 20000 }).catch(() => {});

	const state = {
		omniboxValue: await page.inputValue("#search").catch(() => "no-input"),
		tabs: await page.$$eval(".tab-item", (els) => els.map((e) => e.textContent)),
		activeTab: await page.$eval(".tab-item.active", (e) => e.textContent).catch(() => null),
		frames: await page.$$eval("iframe.tab-iframe", (els) =>
			els.map((e) => ({ display: e.style.display, src: e.src.slice(0, 80) }))
		),
		bookmarksBar: await page.$$eval(".bookmark-item", (els) =>
			els.map((e) => e.textContent)
		),
	};
	console.log("INITIAL:", JSON.stringify(state, null, 1));

	// type a url and press enter
	await page.fill("#search", "duckduckgo.com");
	await page.keyboard.press("Enter");
	await page.waitForTimeout(8000);

	console.log(
		"AFTER NAV:",
		JSON.stringify(
			{
				omniboxValue: await page.inputValue("#search").catch(() => "no-input"),
				activeTab: await page.$eval(".tab-item.active", (e) => e.textContent).catch(() => null),
				frames: await page.$$eval("iframe.tab-iframe", (els) =>
					els.map((e) => ({ display: e.style.display, src: e.src.slice(0, 100) }))
				),
				visibilty: await page.evaluate(() => {
					const f = document.querySelector("iframe.tab-iframe");
					if (!f) return "no-frame";
					const style = getComputedStyle(f);
					return { display: style.display, visibility: style.visibility, rect: f.getBoundingClientRect().toJSON() };
				}),
			},
			null,
			1
		)
	);

	// try bookmarking
	await page.click(".bookmark-btn").catch((e) => console.log("star click err:", String(e).slice(0, 100)));
	await page.waitForTimeout(1500);
	console.log(
		"BOOKMARKS:",
		JSON.stringify(
			await page.evaluate(() => {
				const b = JSON.parse(localStorage.getItem("dls-scramjet-demo-settings") || "{}");
				return { bookmarks: b.bookmarks, bookmarksBar: [...document.querySelectorAll(".bookmark-item")].map((e) => e.textContent) };
			})
		)
	);

	console.log("ERRORS:", JSON.stringify(errors.slice(0, 12), null, 1));
	await browser.close();
})().catch((e) => {
	console.error("FATAL:", e);
	process.exit(1);
});
