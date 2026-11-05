import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Gateway } from "../src/gateway/server.ts";

/**
 * W10：PWA 静态文件的服务端响应头（仿 web-injection.test.ts 起服务方式）。
 *
 * sw.js 与 manifest 必须带 cache-control: no-cache —— 否则浏览器 HTTP 缓存把旧
 * 版本钉死，SW 更新与 manifest 变更可能长期不可达；新增 MIME 类型必须正确
 * （application/manifest+json 才会被浏览器当 manifest 接受）；CSP 对新文件不放宽
 * （worker-src/manifest-src 回落 default-src 'self'，无需显式写出）。读真实响应头
 * 而不是源码：多一行不带这些头的静态路径只有这里看得出来。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));

async function withGateway(run: (port: number) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "web-pwa-"));
	const gw = new Gateway({
		mode: "demo",
		port: 0,
		host: "127.0.0.1",
		token: "t",
		policyFile: join(REPO, "config/policy.yaml"),
		auditFile: join(dir, "a.jsonl"),
		workspaceRoot: join(dir, "ws"),
		webRoot: join(REPO, "web"),
	});
	const port = await gw.listen();
	try {
		await run(port);
	} finally {
		await gw.close();
	}
}

test("manifest 与 sw.js 的 content-type / cache-control / CSP", async () => {
	await withGateway(async (port) => {
		for (const [path, contentType] of [
			["/manifest.webmanifest", "application/manifest+json"],
			["/sw.js", "text/javascript; charset=utf-8"],
		] as const) {
			const res = await fetch(`http://127.0.0.1:${port}${path}`);
			assert.equal(res.status, 200, `${path} 必须可访问`);
			assert.equal(res.headers.get("content-type"), contentType, `${path} content-type 错误（浏览器按它决定能否当 manifest/SW 用）`);
			assert.equal(res.headers.get("cache-control"), "no-cache", `${path} 必须 no-cache，否则 HTTP 缓存钉住旧版本，SW/manifest 更新不可达`);
			// CSP 不放宽：worker-src/manifest-src 回落 default-src 'self'
			const csp = res.headers.get("content-security-policy");
			assert.ok(csp, `${path} 必须带 CSP`);
			assert.match(csp!, /default-src 'self'/);
			assert.ok(!csp!.includes("unsafe-inline") && !csp!.includes("unsafe-eval"));
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");
		}
	});
});

test("图标 PNG 的 MIME；其余静态资源不带 cache-control（维持原状）", async () => {
	await withGateway(async (port) => {
		const icon = await fetch(`http://127.0.0.1:${port}/icon-512.png`);
		assert.equal(icon.status, 200);
		assert.equal(icon.headers.get("content-type"), "image/png", "PNG 图标必须 image/png");
		const svg = await fetch(`http://127.0.0.1:${port}/icon.svg`);
		assert.equal(svg.headers.get("content-type"), "image/svg+xml");
		// 既有静态头不变：app.js / index.html 不引入 cache-control（本次改动只加 sw.js/manifest）
		for (const path of ["/app.js", "/index.html", "/app.css"]) {
			const res = await fetch(`http://127.0.0.1:${port}${path}`);
			assert.equal(res.status, 200);
			assert.equal(res.headers.get("cache-control"), null, `${path} 不应带 cache-control —— 其余静态头保持原状`);
		}
	});
});
