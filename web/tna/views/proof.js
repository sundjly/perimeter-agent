/** 证据里「数字」和「怎么自己验证」的部分：性能对比、复现步骤、活预览。 */
import { writeClipboard } from "../browser.js";
import { h, icon } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { reproSteps } from "../review-model.js";
import { button, tag } from "../ui.js";

export async function copyText(ctx, text) {
	try {
		await writeClipboard(text);
		ctx.say(tr`已复制`);
	} catch {
		ctx.say(tr`无法自动复制，请选中文字后手动复制。`, "bad");
	}
}

const number = (n, unit) => {
	if (unit === "B" && Math.abs(n) >= 1024) return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MB` : `${(n / 1024).toFixed(1)} KB`;
	return `${Number.isInteger(n) ? n : Number(n.toPrecision(4))} ${unit}`;
};

export function perfView(card, evidenceItem) {
	const rows = card.evidence.filter((e) => e.kind === "perf" && e.perf);
	if (rows.length === 0) return null;
	return h("div", { className: "perf" }, h("h4", null, tr`性能对比`), h("ul", { className: "plain" }, rows.map((e) => {
		const { before, after, unit, changePct, tolerancePct } = e.perf;
		return h("li", { className: e.ok === false ? "perf-row worse" : "perf-row" },
			h("span", { className: "perf-name" }, ts(e.title)),
			h("span", { className: "perf-numbers" }, before === undefined ? tr`没有改动前的数` : number(before, unit), " → ", h("strong", null, number(after, unit))),
			before === undefined ? tag(tr`没法比较`, "strong") : e.ok === false ? tag(tr`变差 ${changePct === undefined ? "" : `${Math.abs(changePct)}%`}`, "strong")
				: tag(changePct ? tr`${changePct > 0 ? "+" : ""}${changePct}%，在容差 ${tolerancePct}% 内` : tr`没有变化`, "quiet"),
			evidenceItem(e));
	})));
}

/** 验收前分支还没推出去：把看到的改动存成补丁 */
async function savePatch(ctx, card, artifact, name) {
	const { text, truncated } = await ctx.api.text(`/tasks/${encodeURIComponent(card.taskId)}/artifacts/${encodeURIComponent(artifact.id)}`);
	if (truncated || artifact.meta?.truncated) ctx.say(tr`改动太大，下载的补丁不完整。请用活预览，或验收后在分支上看。`, "bad");
	const url = URL.createObjectURL(new Blob([text], { type: "text/x-patch" }));
	h("a", { href: url, download: name }).click();
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function reproView(ctx, card) {
	const list = card.evidence.filter((e) => e.kind === "repro" && e.repro);
	if (list.length === 0) return null;
	const key = `repro:${card.taskId}`;
	const open = ctx.isOpen(key);
	const one = (e) => {
		const patch = `${card.taskId}${list.length > 1 ? `-${e.repro.repo}` : ""}.patch`.replace(/[^\w.-]/g, "_");
		const steps = reproSteps(e.repro, { accepted: card.state === "accepted", patch });
		const diff = card.artifacts.find((a) => a.kind === "diff" && a.repo === e.repro.repo && (e.taskId === undefined || a.taskId === e.taskId));
		return h("div", null, list.length > 1 && h("h4", null, e.repro.repo),
			h("ol", { className: "repro" }, steps.map((s) => h("li", null, h("span", null, s.text),
				s.commands[0]?.startsWith("git apply") && diff && button(ctx, tr`下载补丁`, () => ctx.act(key, () => savePatch(ctx, card, diff, patch)), { kind: "link", busyKey: key }),
				h("div", { className: "command-line" }, h("pre", null, s.commands.join("\n")),
					h("button", { type: "button", className: "icon-btn", ariaLabel: tr`复制`, title: tr`复制`, on: { click: () => void copyText(ctx, s.commands.join("\n")) } }, icon("copy")))))),
			button(ctx, tr`复制全部命令`, () => copyText(ctx, steps.flatMap((s) => s.commands).join("\n")), { key: `${key}:all:${e.id}` }));
	};
	return h("section", { className: "block block-repro" },
		h("button", { type: "button", className: "block-head", ariaExpanded: String(open), data: { key }, on: { click: () => ctx.setOpen(key, !open) } },
			h("span", { className: "block-title" }, tr`怎么自己验证`), h("span", { className: "hint" }, tr`照着做就能在本机跑一遍`), h("span", { className: "chevron", ariaHidden: "true" }, icon("down"))),
		open && h("div", { className: "block-body" }, list.map(one)));
}

// ── 活预览 ────────────────────────────────────────────

const lives = new Map();
const POLL = { starting: 800, running: 20_000 };
/** 只有回环地址能做成链接：别的都不是这里起的 */
const LOCAL = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}\//;

export function liveView(ctx, card) {
	const id = card.taskId;
	const path = `/tasks/${encodeURIComponent(id)}/preview`;
	let live = lives.get(id);
	const here = () => ctx.route.view === "review" && ctx.route.id === id;
	const take = (status) => {
		clearTimeout(live.timer);
		// 没有预览可开、也没变化时不重画：重画会打断正在点的按钮
		const before = JSON.stringify(live.status);
		live.status = status;
		const wait = POLL[status.state];
		if (wait) live.timer = setTimeout(() => here() && document.visibilityState === "visible" ? void read() : (live.stale = true), wait);
		if (before === undefined ? status.available : before !== JSON.stringify(status)) ctx.render();
	};
	const read = () => ctx.api.get(path).then(take, () => {});
	if (!live) {
		lives.set(id, (live = {}));
		void read();
	} else if (live.stale && here()) {
		live.stale = false;
		void read();
	}
	const { status } = live;
	if (!status?.available && status?.state !== "running") return null;
	const busyKey = `live:${id}`;
	const send = (suffix = "") => ctx.act(busyKey, async () => take(await ctx.api.write(path + suffix)));
	if (status.state === "off" || status.state === "failed") {
		return h("div", { className: "live" },
			h("div", null, h("strong", null, tr`想亲手点一点？`), h("p", { className: "hint" }, status.state === "failed" ? tr`没起来：${ts(status.reason)}` : tr`把送审的这一版跑起来，闲置会自动停。`)),
			button(ctx, status.state === "failed" ? tr`再试一次` : tr`打开活预览`, () => send(), { busyKey, key: busyKey }));
	}
	if (status.state === "starting") return h("div", { className: "live", role: "status" }, h("span", { className: "spinner" }), h("span", null, tr`正在起预览，第一次可能要装依赖…`), button(ctx, tr`取消`, () => send("/stop"), { kind: "quiet", busyKey }));
	const port = new URL(status.origin).port;
	return h("div", { className: "live on" },
		h("div", null, h("strong", null, tr`活预览开着`),
			h("p", null, status.urls.filter((u) => LOCAL.test(u)).map((u) => [h("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, new URL(u).pathname + new URL(u).search), " "])),
			h("p", { className: "hint" }, tr`闲置 ${Math.round(status.idleStopMs / 60_000)} 分钟自动停。`),
			!status.sameMachine && h("p", { className: "hint" }, tr`它只在服务器本机监听。在你的电脑上先转发端口再点开：`, h("code", null, `ssh -N -L ${port}:127.0.0.1:${port} <server>`))),
		button(ctx, tr`停掉`, () => send("/stop"), { busyKey, key: busyKey }));
}
