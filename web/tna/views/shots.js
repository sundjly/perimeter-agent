/** 改动前后的画面：滑动对比、并排、在图上框一块留言。 */
import { h, icon } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { formatRatio, shotPairs } from "../review-model.js";
import { button, input, lazyBlock, tag } from "../ui.js";
import { openViewer } from "./viewer.js";

const MODES = ["slide", "both"];
const size = (v) => (v ? `${v.width}×${v.height}` : "");
const FULL = { x: 0, y: 0, w: 1, h: 1 };
/** 手一抖划出来的小点不算框选 */
const MIN_BOX = 0.012;

export const bitmap = (ctx, card, evidenceId) => ctx.lazy(`shot:${evidenceId}`, async () =>
	createImageBitmap(await ctx.api.blob(`/tasks/${encodeURIComponent(card.taskId)}/evidence/${encodeURIComponent(evidenceId)}`)));

export function draw(image, label, className = "") {
	const canvas = h("canvas", { width: image.width, height: image.height, role: "img", ariaLabel: label, className });
	canvas.getContext("2d").drawImage(image, 0, 0);
	return canvas;
}

/** 只画一块，四周留一点余地；用来对照意见落实没有 */
export function crop(image, region, label) {
	const pad = 0.03;
	const x = Math.max(0, region.x - pad) * image.width;
	const y = Math.max(0, region.y - pad) * image.height;
	const w = Math.max(1, Math.min(image.width, (region.x + region.w + pad) * image.width) - x);
	const hh = Math.max(1, Math.min(image.height, (region.y + region.h + pad) * image.height) - y);
	const canvas = h("canvas", { width: Math.round(w), height: Math.round(hh), role: "img", ariaLabel: label });
	canvas.getContext("2d").drawImage(image, x, y, w, hh, 0, 0, w, hh);
	return canvas;
}

const place = ({ x, y, w, h: height }) => ({ "--x": `${x * 100}%`, "--y": `${y * 100}%`, "--w": `${w * 100}%`, "--h": `${height * 100}%` });

/** 滑杆铺满整张图：鼠标拖、手指划、方向键都是同一个原生控件 */
function slider(before, after, at, onMove, key) {
	const box = h("div", { className: "compare", vars: { "--at": `${at}%` } },
		draw(before, tr`改动前`), draw(after, tr`改动后`, "after"),
		h("span", { className: "compare-line", ariaHidden: "true" }, h("span", { className: "compare-knob" })),
		h("span", { className: "compare-name left", ariaHidden: "true" }, tr`改动前`), h("span", { className: "compare-name right", ariaHidden: "true" }, tr`改动后`),
		h("input", {
			type: "range", min: "0", max: "100", step: "1", value: String(at), className: "compare-range", data: key ? { key } : {}, ariaLabel: tr`左右拖动，对比改动前后`,
			on: {
				input: (e) => {
					box.style.setProperty("--at", `${e.target.value}%`);
					onMove(Number(e.target.value));
				},
			},
		}));
	return box;
}

function regionLayer(rect, onPick) {
	const mark = h("span", { className: "region-mark", hidden: !rect || rect === FULL, vars: place(rect ?? FULL) });
	const layer = h("div", { className: "region-layer" }, mark);
	let from;
	const at = (e) => {
		const box = layer.getBoundingClientRect();
		const clamp = (v) => Math.min(1, Math.max(0, v));
		return [clamp((e.clientX - box.left) / box.width), clamp((e.clientY - box.top) / box.height)];
	};
	const rectTo = (e) => {
		const [x, y] = at(e);
		return { x: Math.min(x, from[0]), y: Math.min(y, from[1]), w: Math.abs(x - from[0]), h: Math.abs(y - from[1]) };
	};
	layer.addEventListener("pointerdown", (e) => {
		if (e.button > 0) return;
		e.preventDefault();
		from = at(e);
		layer.setPointerCapture(e.pointerId);
	});
	layer.addEventListener("pointermove", (e) => {
		if (!from) return;
		mark.hidden = false;
		for (const [key, v] of Object.entries(place(rectTo(e)))) mark.style.setProperty(key, v);
	});
	layer.addEventListener("pointerup", (e) => {
		if (!from) return;
		const picked = rectTo(e);
		from = undefined;
		onPick(picked.w >= MIN_BOX && picked.h >= MIN_BOX ? Object.fromEntries(Object.entries(picked).map(([k, v]) => [k, Math.round(v * 10_000) / 10_000])) : FULL);
	});
	layer.addEventListener("pointercancel", () => (from = undefined));
	return layer;
}

/** 之前在这张图上框过的地方 */
const marks = (comments) => comments.map((c, i) => h("span", { className: "region-mark noted", vars: place(c.anchor.region) }, h("span", { className: "region-no" }, i + 1)));

function pairView(ctx, card, pair, addComment) {
	const { before, after } = pair;
	const base = `pair:${card.taskId}:${pair.key}`;
	const mode = before && after ? ctx.draft(`${base}:mode`, "slide") : "both";
	const picking = after && ctx.isOpen(`${base}:pick`);
	const images = [before, after].map((e) => e && bitmap(ctx, card, e.id));
	const noted = after ? card.comments.filter((c) => c.status === "open" && c.anchor?.artifactId === after.id && c.anchor.region) : [];
	const setMode = (next) => {
		ctx.setDraft(`${base}:mode`, next);
		ctx.render();
	};
	const wait = images.find((r) => r && r.state !== "ok");
	const overlay = (node) => h("div", { className: "shot-frame" }, node, noted.length > 0 && marks(noted));
	const stage = () => {
		if (picking) {
			return h("div", { className: "shot-frame picking" }, draw(images[1].value, tr`改动后`), marks(noted),
				regionLayer(ctx.draft(`${base}:rect`, FULL), (rect) => {
					ctx.setDraft(`${base}:rect`, rect);
					ctx.afterRender(() => document.querySelector(`[data-key="${CSS.escape(`${base}:text`)}"]`)?.focus());
					ctx.render();
				}));
		}
		if (mode === "slide") return overlay(slider(images[0].value, images[1].value, ctx.draft(`${base}:at`, 50), (v) => ctx.setDraft(`${base}:at`, v), `${base}:at`));
		return h("div", { className: "shots" }, [[before, tr`改动前`], [after, tr`改动后`]].map(([e, name], i) => e && h("figure", null,
			h("figcaption", null, name), i === 1 ? overlay(draw(images[1].value, name)) : h("div", { className: "shot-frame" }, draw(images[0].value, name)))));
	};
	const open = () => openViewer({
		title: `${pair.title} ${size(pair.viewport)}`,
		body: () => (before && after ? slider(images[0].value, images[1].value, 50, () => {}) : draw((images[0] ?? images[1]).value, pair.title)),
	});
	const names = { slide: tr`滑动对比`, both: tr`并排` };
	return h("figure", { className: pair.viewport?.width < 600 ? "pair slim" : "pair", data: { pair: pair.title } },
		h("figcaption", { className: "pair-head" },
			h("span", { className: "path" }, pair.title), pair.viewport && h("span", { className: "hint" }, size(pair.viewport)), pair.repo && card.kind === "requirement" && h("span", { className: "hint" }, pair.repo),
			!before && tag(tr`改动前没有这一页`), !after && tag(tr`改动后没有截到`, "strong"), pair.diffRatio !== undefined && tag(formatRatio(pair.diffRatio), pair.diffRatio > 0 ? "accent" : "quiet"),
			h("span", { className: "pair-tools" },
				before && after && !picking && h("span", { className: "seg", role: "group", ariaLabel: tr`怎么对比` }, MODES.map((m) =>
					button(ctx, names[m], () => setMode(m), { ariaPressed: String(mode === m), key: `${base}:${m}` }))),
				!wait && h("button", { type: "button", className: "icon-btn", ariaLabel: tr`放大看`, title: tr`放大看`, on: { click: open } }, icon("expand")),
				after && addComment && button(ctx, picking ? tr`取消` : tr`框选留言`, () => ctx.setOpen(`${base}:pick`, !picking), { ariaPressed: String(Boolean(picking)), key: `${base}:pick` }))),
		wait ? lazyBlock(wait, () => null) : stage(),
		picking && h("div", { className: "comment-form" },
			h("p", { className: "hint" }, ctx.draft(`${base}:rect`, FULL) === FULL ? tr`在图上拖出你要说的地方；不框就是在说整个画面。` : tr`已框好，写下这里要改什么。`),
			input(ctx, `${base}:text`, { tagName: "textarea", rows: 2, ariaLabel: tr`对这块画面的意见`, placeholder: tr`这里哪里要改` }),
			button(ctx, tr`添加评论`, () => addComment(`${base}:text`, undefined, {
				artifactId: after.id, path: pair.title.slice(0, 1024), region: ctx.draft(`${base}:rect`, FULL), ...(pair.viewport ? { viewport: pair.viewport } : {}),
			}, () => {
				ctx.clearDraft(`${base}:rect`);
				ctx.setOpen(`${base}:pick`, false);
			}), { kind: "primary", busyKey: `comment:${card.taskId}` })),
		noted.length > 0 && h("ol", { className: "noted" }, noted.map((c) => h("li", null, h("strong", null, c.by), " ", c.text))));
}

/** 没有可见变化的收成一行；全都没变时说明白，不拿一排一样的图占地方 */
export function shotsView(ctx, card, addComment) {
	const pairs = shotPairs(card);
	if (pairs.length === 0) return null;
	const same = pairs.filter((p) => p.diffRatio === 0);
	const moved = pairs.filter((p) => p.diffRatio !== 0);
	const key = `same:${card.taskId}`;
	const open = ctx.isOpen(key);
	return h("div", { className: "pairs" },
		moved.map((p) => pairView(ctx, card, p, addComment)),
		same.length > 0 && h("div", { className: "same" },
			h("p", null, tag(tr`无可见变化`, "quiet"), " ", same.map((p) => `${p.title} ${size(p.viewport)}`).join(tr`、`), " ",
				button(ctx, open ? tr`收起` : tr`看截图`, () => ctx.setOpen(key, !open), { kind: "link", key, ariaExpanded: String(open) })),
			open && same.map((p) => pairView(ctx, card, p, addComment))));
}

/** 上一版框过的位置，新旧各截一小块并排放 */
export function regionFate(ctx, card, comment) {
	const { anchor } = comment;
	const now = shotPairs(card).find((p) => p.title === anchor.path && size(p.viewport) === size(anchor.viewport))?.after;
	if (!now || now.id === anchor.artifactId) return null;
	const [old, next] = [bitmap(ctx, card, anchor.artifactId), bitmap(ctx, card, now.id)];
	const part = (res, name) => h("figure", null, h("figcaption", { className: "hint" }, name), lazyBlock(res, (image) => crop(image, anchor.region, `${name} ${ts(anchor.path)}`)));
	return h("div", { className: "shots fate" }, part(old, tr`提意见时`), part(next, tr`现在`));
}
