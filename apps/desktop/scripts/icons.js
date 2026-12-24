/** 由 web/tna/icon.svg 生成各尺寸图标；图标改了才需要重跑，结果提交在 assets/。要有 playwright。 */
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const out = resolve(import.meta.dirname, "../assets");
const mark = (color, width) => `<path d="M8 17l5 5 11-12" fill="none" stroke="${color}" stroke-width="${width}"/>`;
const svg = (body, view = "0 0 32 32") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}">${body}</svg>`;
const app = svg(`<rect width="32" height="32" rx="7" fill="#1b1b1f"/>${mark("#fff", 3.5)}`);
const IMAGES = [
	// macOS 的图标四周要留白
	["icon.png", 1024, svg(`<rect width="32" height="32" rx="7" fill="#1b1b1f"/>${mark("#fff", 3.5)}`, "-3 -3 38 38")],
	["tray.png", 32, app], ["tray@2x.png", 64, app],
	["trayTemplate.png", 18, svg(mark("#000", 4), "4 4 24 24")], ["trayTemplate@2x.png", 36, svg(mark("#000", 4), "4 4 24 24")],
	["overlay.png", 32, svg('<circle cx="16" cy="16" r="15" fill="#d92d20"/>')],
];
const browser = await chromium.launch();
const page = await browser.newPage();
for (const [name, size, source] of IMAGES) {
	await page.setViewportSize({ width: size, height: size });
	await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`);
	writeFileSync(join(out, name), await page.screenshot({ omitBackground: true }));
}
await browser.close();
