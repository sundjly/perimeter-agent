/** 证据包的编排侧：把采集结果登记成证据与产物、生成复现步骤、把留言的位置说给 agent 听、取方案稿正文。 */
import { extname } from "node:path";
import type { EvidenceConfig, ReproInfo } from "../evidence/ports.ts";
import { touchesUi } from "../review/risk.ts";
import type { CommentAnchor, DecisionOption, EvidenceRef, OptionPreview, Task, TaskEventBody } from "../types.ts";
import { clip, type Core, errorText, type Submission } from "./context.ts";
import type { WorkspaceDiff } from "./ports.ts";
import type { ReportOption } from "./report.ts";

export const MAX_PREVIEW_BYTES = 1024 * 1024;

export function evidenceConfig(core: Core, tenantId: string, repo: string): EvidenceConfig | undefined {
	return core.projectOfRepo(tenantId, repo)?.repos.find((r) => r.id === repo)?.evidence;
}

export interface Gathered {
	evidence: EvidenceRef[];
	documents: Extract<TaskEventBody, { type: "artifact.attached" }>[];
	unverified: string[];
	failures: string[];
}

export async function gatherEvidence(core: Core, task: Task, submission: Submission, diff: WorkspaceDiff, sessionRef: string, signal: AbortSignal): Promise<Gathered> {
	const { evidence: collector, db } = core.settings;
	const { tenantId } = task;
	const none: Gathered = { evidence: [], documents: [], unverified: [], failures: [] };
	if (!collector || diff.files.length === 0) return none;
	const config = evidenceConfig(core, tenantId, submission.repo) ?? {};
	const repro = reproEvidence(core, task, submission, diff);
	let out;
	try {
		out = await collector.collect({ tenantId, repo: submission.repo, sessionRef, config, diff, touchesUi: touchesUi(diff.files), signal });
	} catch (err) {
		return { ...none, evidence: [repro], unverified: [`证据没有采全：${clip(errorText(err), 200)}`] };
	}
	return {
		unverified: out.unverified.map((u) => clip(u, 500)),
		failures: out.failures.map((f) => clip(f, 500)),
		evidence: [...out.items.map(({ body, mediaType, title, command, ...item }) => ({
			...item, id: core.newId("ev"), title: clip(title, 200), criterionIds: [], collectedBy: "system" as const, runId: submission.runId,
			blob: db.putBlob(tenantId, body, mediaType), ...(command === undefined ? {} : { command }),
		})), repro],
		documents: out.documents.map(({ path, text, truncated }) => ({
			type: "artifact.attached" as const,
			artifact: {
				id: core.newId("doc"), kind: "document" as const, title: path, repo: submission.repo, runId: submission.runId,
				blob: db.putBlob(tenantId, text), meta: { path, truncated },
			},
		})),
	};
}

/** 审阅人照着做就能自己验证一遍；验收前分支还没推出去，靠下载改动来还原 */
function reproEvidence(core: Core, task: Task, submission: Submission, diff: WorkspaceDiff): EvidenceRef {
	const config = evidenceConfig(core, task.tenantId, submission.repo);
	const preview = config?.preview;
	const port = "4173";
	const at = preview?.url.replaceAll("{port}", port);
	const repro: ReproInfo = {
		repo: submission.repo, base: diff.baseCommit, branch: `tna/${task.id}`,
		checks: [...new Set((task.contract?.criteria ?? []).filter((c) => c.command && (c.repo === undefined || c.repo === submission.repo)).map((c) => c.command!))],
		...(config?.setup ? { setup: config.setup } : {}),
		...(preview && at ? { preview: { command: preview.command.replaceAll("{port}", port), urls: preview.paths.map((p) => new URL(p, at).href) } } : {}),
	};
	return { id: core.newId("ev"), kind: "repro", title: "怎么自己验证", criterionIds: [], collectedBy: "system", runId: submission.runId, repro };
}

const percent = (n: number) => `${Math.round(n * 100)}%`;

/** 留言指的是哪里：agent 看不见截图上的框，位置要写成话 */
export function anchorText(anchor: CommentAnchor | undefined): string {
	if (!anchor) return "";
	const quote = anchor.quote ? `（所指原文：${anchor.quote}）` : "";
	if (anchor.region) {
		const { x, y, w, h } = anchor.region;
		const size = anchor.viewport ? `，视口 ${anchor.viewport.width}×${anchor.viewport.height}` : "";
		return ` @页面 ${anchor.path ?? "（未知）"}（改动后的截图${size}）上框选的区域：左 ${percent(x)}、上 ${percent(y)}、宽 ${percent(w)}、高 ${percent(h)}（相对整张截图）${quote}`;
	}
	const block = /^block:(\d+)$/.exec(anchor.selector ?? "")?.[1];
	const where = block !== undefined ? `，第 ${Number(block) + 1} 段` : anchor.selector ? `，元素 ${anchor.selector}` : "";
	if (!anchor.path) return where ? ` @${where.slice(1)}${quote}` : quote;
	return ` @${anchor.path}${anchor.line === undefined ? "" : `:${anchor.line}`}${where}${quote}`;
}

const PREVIEW_KINDS: Readonly<Record<string, OptionPreview["kind"]>> = {
	".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image", ".html": "html", ".htm": "html", ".md": "markdown",
};
/** 扩展名不算数，内容得真是这种图：它会原样发给浏览器 */
const MAGIC: [string, (b: Buffer) => boolean][] = [
	["image/png", (b) => b.subarray(0, 8).toString("latin1") === "\x89PNG\r\n\x1a\n"],
	["image/jpeg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
	["image/webp", (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP"],
];

/** 在问人之前把方案稿取进 blob：工作区之后还会变，审批人看到的必须是提问时的那份 */
export async function captureOptions(core: Core, tenantId: string, sessionRef: string, options: ReportOption[]): Promise<DecisionOption[]> {
	const { evidence, db } = core.settings;
	return Promise.all(options.map(async ({ preview, ...option }): Promise<DecisionOption> => {
		if (!preview) return option;
		if ("markdown" in preview) return { ...option, preview: { kind: "markdown", blob: db.putBlob(tenantId, preview.markdown) } };
		const kind = PREVIEW_KINDS[extname(preview.file).toLowerCase()];
		const bytes = kind && await evidence?.readFile(sessionRef, preview.file, MAX_PREVIEW_BYTES).catch(() => undefined);
		if (!bytes) return option;
		const buf = Buffer.from(bytes);
		const type = kind === "image" ? MAGIC.find(([, match]) => match(buf))?.[0] : "text/plain; charset=utf-8";
		return type ? { ...option, preview: { kind, blob: db.putBlob(tenantId, buf, type), path: preview.file } } : option;
	}));
}
