/** 决策方案的样稿：并排看 2~3 个方案，点开放大，在大图里也能直接选。 */
import { h, icon } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { button, lazyBlock } from "../ui.js";
import { documentNodes } from "./documents.js";
import { draw } from "./shots.js";
import { openViewer, sandboxFrame } from "./viewer.js";

const at = (taskId, request, i) => `/tasks/${encodeURIComponent(taskId)}/decisions/${encodeURIComponent(request.id)}/options/${i}`;

function content(ctx, taskId, request, i) {
	const { preview, label } = request.options[i];
	const key = `option:${taskId}:${request.id}:${i}`;
	if (preview.kind === "image") return lazyBlock(ctx.lazy(key, async () => createImageBitmap(await ctx.api.blob(at(taskId, request, i)))), (image) => draw(image, ts(label)));
	return lazyBlock(ctx.lazy(key, () => ctx.api.text(at(taskId, request, i))), ({ text }) => h("div", { className: "doc-body" }, documentNodes(text)));
}

export function optionPreviews(ctx, taskId, request, choose) {
	const shown = request.options.map((o, i) => (o.preview ? i : -1)).filter((i) => i >= 0);
	if (shown.length === 0) return null;
	const show = async (i) => {
		const { label, consequence, preview } = request.options[i];
		let node;
		if (preview.kind === "html") {
			try {
				node = sandboxFrame((await ctx.api.write(`${at(taskId, request, i)}/open`)).url, ts(label));
			} catch (err) {
				return ctx.say(err.message, "bad");
			}
		}
		const step = (d) => {
			const next = shown[shown.indexOf(i) + d];
			return next === undefined ? undefined : () => void show(next);
		};
		openViewer({
			title: `${i + 1} · ${ts(label)}`, prev: step(-1), next: step(1), body: () => node ?? content(ctx, taskId, request, i),
			foot: (close) => [h("span", null, ts(consequence)), choose && button(ctx, tr`就选这个`, () => {
				close();
				choose(i);
			}, { kind: "primary" })],
		});
	};
	return h("div", { className: "previews" }, shown.map((i) => {
		const { label, preview } = request.options[i];
		return h("figure", null,
			h("button", { type: "button", className: "preview-card", ariaLabel: tr`放大看方案 ${i + 1}：${ts(label)}`, data: { key: `option:${request.id}:${i}` }, on: { click: () => void show(i) } },
				// HTML 稿不在列表里直接渲染：列表会随刷新重画，框会跟着闪
				h("span", { className: "preview-body", inert: true }, preview.kind === "html" ? h("span", { className: "preview-html" }, icon("expand"), tr`网页稿，点开看`) : content(ctx, taskId, request, i))),
			h("figcaption", null, h("strong", null, i + 1), " ", ts(label)));
	}));
}
