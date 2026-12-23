/** 由同一个对勾生成手机要的几张图；图标改了才需要重跑，结果提交在 assets/。要有 playwright。 */
const { writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { chromium } = require("playwright");

const out = resolve(__dirname, "../assets");
const mark = (color, width = 3.5) => `<path d="M8 17l5 5 11-12" fill="none" stroke="${color}" stroke-width="${width}"/>`;
const svg = (body, view = "0 0 32 32") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}">${body}</svg>`;
const IMAGES = [
	// iOS 自己切圆角，整张铺满、不能透明
	["icon.png", 1024, svg(`<rect x="-10" y="-10" width="60" height="60" fill="#1b1b1f"/>${mark("#fff")}`, "-2 -2 36 36")],
	// 安卓只保证中间三分之二看得见
	["android-foreground.png", 1024, svg(mark("#fff"), "-9 -9 50 50")],
	["splash.png", 384, svg(`<rect width="32" height="32" rx="7" fill="#1b1b1f"/>${mark("#fff")}`)],
	["notification.png", 96, svg(mark("#fff", 4), "4 4 24 24")],
];
(async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	for (const [name, size, source] of IMAGES) {
		await page.setViewportSize({ width: size, height: size });
		await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`);
		writeFileSync(join(out, name), await page.screenshot({ omitBackground: name !== "icon.png" }));
	}
	await browser.close();
})();
