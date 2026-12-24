/** 审阅体验的假数据与接口：多页面截图、性能对比、文档、复现、方案稿、活预览、接管路径、推送订阅。 */
import { encodePng, fileDiff } from "./tna-web-server.mjs";

const MIN = 60_000;
export const WORKSPACE = "/home/lin/tna workspaces/t-running";
const TICKET = "A".repeat(43);
const HTML = "<!doctype html><title>稿</title><body style=\"font-family:sans-serif;padding:40px\"><h1>方案三：弹窗</h1><script>parent.__escaped=1</script>";

/** 示意用的登录页：variant 决定按钮位置与第三方登录有没有 */
function page(w, h, variant) {
	const raw = Buffer.alloc((w * 3 + 1) * h);
	const rect = (x, y, rw, rh, color) => {
		for (let j = Math.max(0, y); j < Math.min(h, y + rh); j++) for (let i = Math.max(0, x); i < Math.min(w, x + rw); i++) raw.set(color, j * (w * 3 + 1) + 1 + i * 3);
	};
	const [ink, soft, blue, white] = [[30, 34, 44], [214, 219, 228], [47, 96, 214], [255, 255, 255]];
	rect(0, 0, w, h, [242, 244, 248]);
	rect(0, 0, w, 56, white);
	rect(24, 20, 90, 16, ink);
	for (let i = 0; i < (w > 600 ? 4 : 1); i++) rect(w - 100 - i * 90, 22, 60, 12, soft);
	const cw = Math.min(400, w - 48);
	const x = (w - cw) >> 1;
	const top = 120;
	if (variant === "home") {
		rect(24, 100, Math.min(520, w - 48), 34, ink);
		rect(24, 150, Math.min(420, w - 48), 14, soft);
		for (let i = 0; i < 3; i++) rect(24 + i * ((w - 48) / 3 | 0), 220, ((w - 48) / 3 | 0) - 16, 260, white);
		return encodePng(w, h, raw);
	}
	rect(x, top, cw, 440, white);
	rect(x + 32, top + 36, 130, 22, ink);
	for (const y of [90, 160]) {
		rect(x + 32, top + y, 70, 10, soft);
		rect(x + 32, top + y + 18, cw - 64, 40, [235, 238, 244]);
	}
	if (variant === "old") {
		rect(x + 32, top + 240, cw - 64, 44, blue);
		rect(x + cw / 2 - 40, top + 256, 80, 12, white);
	} else {
		rect(x + 32, top + 236, cw - 64, 46, [226, 235, 252]);
		rect(x + 34, top + 238, 52, 42, blue);
		rect(x + 110, top + 254, 120, 10, [120, 140, 180]);
		rect(x + 32, top + 302, cw - 64, 44, variant === "mid" ? soft : blue);
		rect(x + cw / 2 - 40, top + 318, 80, 12, white);
	}
	return encodePng(w, h, raw);
}

const DOC = `# 登录页接入说明

滑块验证组件 \`<captcha-slider>\` 放在密码框下面，**验证通过前**登录按钮不可点。

## 接入步骤

1. 引入组件脚本
2. 监听 \`verified\` 事件
3. 把令牌带进登录请求

加载失败时回退到图形验证码，见 [回退方案](https://wiki.example/fallback)。

| 事件 | 触发时机 |
|---|---|
| verified | 滑块通过 |
| failed | 连续失败 3 次 |

\`\`\`js
slider.addEventListener("verified", (e) => login(e.detail.token));
\`\`\`
`;
const DOC_DIFF = fileDiff("docs/login.md", ["+# 登录页接入说明", "+", ...DOC.split("\n").slice(2, 9).map((l) => ` ${l}`), "+", "+加载失败时回退到图形验证码，见 [回退方案](https://wiki.example/fallback)。"]);

function tasks(db, now) {
	const put = (id, bytes, type = "image/png") => db.blobs.set(id, { type, body: bytes });
	const base = db.tasks.get("t-bug1");
	const make = (id, over) => {
		const t = { ...structuredClone(base), id, updatedAt: now, ...over };
		db.tasks.set(id, t);
		return t;
	};
	const shot = (id, phase, path, [width, height], variant, more = {}, runId = "r-2") => {
		put(id, page(width, height, variant));
		return { id, kind: "screenshot", title: `${path} ${width}×${height}`, criterionIds: [], blob: id, collectedBy: "system", phase, runId, shot: { path, viewport: { width, height }, ...more } };
	};
	const perf = (id, title, ok, numbers) => {
		put(id, `$ npm run bench\n${JSON.stringify(numbers)}`, "text/plain");
		return { id, kind: "perf", title, criterionIds: [], blob: id, collectedBy: "system", runId: "r-2", ok, command: "npm run bench", perf: { id, tolerancePct: 5, better: "lower", ...numbers } };
	};
	const changed = { x: 0.35, y: 0.42, w: 0.3, h: 0.16 };
	put("a-pages", fileDiff("src/login.tsx", ["   <PasswordInput />", "-  <Submit />", "+  <CaptchaSlider onVerified={setToken} />", "+  <Submit disabled={!token} />"], 22) + DOC_DIFF, "text/plain");
	put("a-doc", DOC, "text/plain");
	make("t-pages", {
		title: "登录页换成滑块验证", taskType: "feature", version: 12, submissions: 2, runs: 2, submissionRunId: "r-2", enteredAt: { in_review: now - 9 * MIN },
		changeGroups: [{ intent: "登录前先过滑块", summary: "密码框下加滑块，通过前登录按钮不可点。", artifactRefs: ["a-pages"], files: ["src/login.tsx"] }, { intent: "写接入说明", summary: "补一份文档。", artifactRefs: ["a-pages"], files: ["docs/login.md"] }],
		artifacts: [
			{ id: "a-pages", kind: "diff", title: "改动", repo: "web-shop", runId: "r-2" },
			{ id: "a-doc", kind: "document", title: "docs/login.md", repo: "web-shop", blob: "a-doc", runId: "r-2", meta: { path: "docs/login.md", truncated: false } },
		],
		evidence: [
			...base.evidence.map((e) => ({ ...e, runId: "r-2" })),
			shot("s-old", "after", "/login", [1280, 800], "mid", {}, "r-1"),
			shot("s-lb", "before", "/login", [1280, 800], "old"), shot("s-la", "after", "/login", [1280, 800], "new", { diffRatio: 0.034, changed }),
			shot("s-mb", "before", "/login", [390, 844], "old"), shot("s-ma", "after", "/login", [390, 844], "new", { diffRatio: 0.091, changed: { x: 0.1, y: 0.4, w: 0.8, h: 0.16 } }),
			shot("s-hb", "before", "/", [1280, 800], "home"), shot("s-ha", "after", "/", [1280, 800], "home", { diffRatio: 0 }),
			perf("p-size", "包体积", true, { unit: "B", before: 412_300, after: 418_900, changePct: 1.6 }),
			perf("p-lcp", "登录页首屏", false, { unit: "ms", before: 820, after: 990, changePct: 20.7 }),
			{ id: "c-pages", kind: "counter", title: "反证：检查管不管用", criterionIds: [], collectedBy: "system", runId: "r-2", counter: { repo: "web-shop", checks: ["test/login.test.tsx"], old: "pass", fresh: "fail", dropped: [], idle: [], unreached: [], tried: 9, caught: 8, missed: [{ path: "src/login.tsx", line: 24, from: "<Submit disabled={!token} />", to: "<Submit disabled={token} />" }], left: 0, held: [], live: true } },
			{ id: "r-pages", kind: "repro", title: "怎么自己验证", criterionIds: [], collectedBy: "system", runId: "r-2", repro: { repo: "web-shop", base: "4f1c2ab9d0e7", branch: "tna/t-pages", checks: ["npm test", "npm run test:e2e"], setup: "npm ci", preview: { command: "npm run dev -- --port 4173", urls: ["http://127.0.0.1:4173/login"] } } },
		],
		risk: { ...base.risk, level: "R1", reasons: ["改到了界面"], unverified: ["没有在 Safari 里看过"] },
		comments: [
			{ id: "o-1", at: now - 80 * MIN, by: "lin", text: "登录按钮别做成灰的，像坏了", status: "addressed", addressedIn: 2, anchor: { artifactId: "s-old", path: "/login", viewport: { width: 1280, height: 800 }, region: { x: 0.36, y: 0.5, w: 0.28, h: 0.1 } } },
			{ id: "o-2", at: now - 79 * MIN, by: "lin", text: "令牌要带进请求", status: "addressed", addressedIn: 2, anchor: { artifactId: "a-old", path: "src/login.tsx", line: 24, quote: "+  <Submit />" } },
			{ id: "o-3", at: now - 78 * MIN, by: "zhao", text: "步骤写细一点", status: "addressed", addressedIn: 2, anchor: { artifactId: "a-doc-old", path: "docs/login.md", selector: "block:3", quote: "1. 引入组件脚本\n2. 监听 `verified` 事件" } },
			{ id: "o-4", at: now - 3 * MIN, by: "zhao", text: "滑块和按钮离得太近", status: "open", anchor: { artifactId: "s-la", path: "/login", viewport: { width: 1280, height: 800 }, region: { x: 0.37, y: 0.44, w: 0.26, h: 0.14 } } },
		],
	});
	put("opt-image", page(800, 500, "new"));
	put("opt-md", "## 滑块\n\n- 一步完成\n- 需要加载 **40 KB** 脚本", "text/plain");
	const waiting = db.tasks.get("t-decide");
	db.tasks.set("t-mock", {
		...structuredClone(waiting), id: "t-mock", title: "选登录验证的样式", createdAt: now - 60 * MIN, waitingOn: { ...waiting.waitingOn, reason: "等你选样式", decisionId: "d-2" },
		decisionRequests: [{
			id: "d-2", taskId: "t-mock", kind: "choice", question: "登录验证用哪种样式？", recommended: 0, timeout: { afterMin: 120, defaultOption: 0 }, createdAt: now - 5 * MIN, status: "open",
			options: [
				{ label: "嵌在表单里的滑块", consequence: "改动最小，手机上也够用", preview: { kind: "image", blob: "opt-image", path: "mocks/a.png" } },
				{ label: "图形验证码", consequence: "不用新脚本，老人不好认", preview: { kind: "markdown", blob: "opt-md" } },
				{ label: "点登录后弹窗", consequence: "表单不变，多一步操作", preview: { kind: "html", blob: "opt-html", path: "mocks/c.html" } },
			],
		}],
	});
}

export function addReview({ db, route, get, missing, on }) {
	if (on) tasks(db, Date.now());
	const state = { previews: new Map(), sameMachine: true, workspace: "local", push: { publicKey: undefined, devices: [] }, tickets: new Set() };
	const status = (id) => ({ available: on, sameMachine: state.sameMachine, state: "off", ...state.previews.get(id) });
	route("GET", "/tasks/:id/preview", ({ params: [id] }) => {
		get(id);
		const now = status(id);
		if (now.state === "starting") state.previews.set(id, { state: "running", origin: "http://localhost:43117", urls: ["http://localhost:43117/login", "http://localhost:43117/"], since: Date.now(), idleStopMs: 15 * MIN });
		return now;
	});
	route("POST", "/tasks/:id/preview", ({ params: [id] }) => {
		state.previews.set(id, state.previewFails ? { state: "failed", reason: "预览命令提前退出" } : { state: "starting" });
		return status(id);
	});
	route("POST", "/tasks/:id/preview/stop", ({ params: [id] }) => {
		state.previews.delete(id);
		return status(id);
	});
	route("GET", "/tasks/:id/workspace", ({ params: [id] }) => {
		get(id);
		return state.workspace === "local" ? { available: true, path: WORKSPACE } : { available: false, reason: state.workspace };
	});
	const option = (id, requestId, n) => get(id).decisionRequests.find((r) => r.id === requestId)?.options[n]?.preview ?? (() => { throw missing(); })();
	route("GET", "/tasks/:id/decisions/:requestId/options/:option", ({ params: [id, requestId, n] }) => ({ raw: db.blobs.get(option(id, requestId, n).blob) }));
	route("POST", "/tasks/:id/decisions/:requestId/options/:option/open", ({ params: [id, requestId, n] }) => {
		option(id, requestId, n);
		return { url: `/tna-sandbox/${TICKET}` };
	});
	route("GET", "/push", () => ({ enabled: Boolean(state.push.publicKey), ...(state.push.publicKey ? { publicKey: state.push.publicKey } : {}) }));
	route("POST", "/push/subscriptions", ({ body }) => {
		state.push.devices.push(body);
		return {};
	});
	route("POST", "/push/unsubscribe", ({ body }) => {
		state.push.devices = state.push.devices.filter((d) => d.endpoint !== body.endpoint);
		return {};
	});
	route("POST", "/push/test", () => ({ devices: state.push.devices.length }));
	db.review = state;
	return state;
}

export function serveSandbox(pathname, res) {
	if (pathname !== `/tna-sandbox/${TICKET}`) return false;
	res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'", "x-content-type-options": "nosniff" });
	res.end(HTML);
	return true;
}
