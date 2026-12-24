/**
 * 证据采集（PRD R-3）：在独立检出上起预览、截图、跑性能对比、取文档正文。
 *
 * 命令只来自仓库配置，并且每次都过一遍策略引擎；采集本身出错只记成「未验证」，不会让任务失败。
 */
import { constants, existsSync } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { Box, Boxes } from "../agents/sandbox.ts";
import type { CommandPolicy } from "../orchestrator/settings.ts";
import { type BrowserLauncher, launcher, type Shot } from "./browser.ts";
import { type Checkout, checkout, sweepCheckouts } from "./checkout.ts";
import { comparePerf, directoryBytes, parseMetric } from "./perf.ts";
import { comparePng } from "./png.ts";
import {
	type Collected, type CollectedItem, type CollectRequest, DEFAULT_VIEWPORTS, type EvidenceCollector, type PerfConfig, type PreviewConfig, SHOTS_GAP, type Viewport,
} from "./ports.ts";
import { startPreview } from "./preview.ts";
import { runCommand } from "./proc.ts";

export interface EvidenceServiceConfig {
	workspaceRoot: string;
	repos: Record<string, { source?: string }>;
	policy: CommandPolicy;
	browser?: BrowserLauncher;
	/** 给了就把检出里的命令放进沙箱；浏览器只访问转发出来的端口，留在宿主 */
	boxes?: Boxes;
	/** 接力的子任务，起点提交在执行端自己的对象库里 */
	relayObjects?(sessionRef: string): string | undefined;
	setupTimeoutMs?: number;
	commandTimeoutMs?: number;
	/** 一次采集的总时限 */
	totalMs?: number;
}

const DOCUMENT = /\.(md|markdown|mdx|txt|rst|adoc)$/i;
const MAX_DOCUMENTS = 8;
const MAX_DOCUMENT_BYTES = 256 * 1024;
const LOG_BYTES = 64 * 1024;

const why = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 500);
const size = (v: Viewport) => `${v.width}×${v.height}`;

/** 读 root 之内的普通文件；路径经过软链接出界、硬链接到别处的一律不读 */
export async function readInside(root: string, path: string, maxBytes: number): Promise<Uint8Array | undefined> {
	if (path.includes("\0") || path.startsWith("/") || path.split(/[\\/]/).some((s) => s === "" || s === "." || s === ".." || s === ".git")) return undefined;
	try {
		const base = await realpath(root);
		const file = await realpath(join(base, path));
		if (!file.startsWith(base + sep)) return undefined;
		const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const info = await handle.stat();
			if (!info.isFile() || info.nlink > 1 || info.size > maxBytes) return undefined;
			return await handle.readFile();
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

export class EvidenceService implements EvidenceCollector {
	#config: EvidenceServiceConfig;
	#browser: BrowserLauncher;
	/** 一次只采一份：浏览器和构建都吃资源，几份一起跑还会让性能数字失真 */
	#queue: Promise<unknown> = Promise.resolve();

	constructor(config: EvidenceServiceConfig) {
		// 上个进程被强杀时留下的检出与它的沙箱
		for (const name of sweepCheckouts()) void config.boxes?.existing(`evidence/${name}`).remove();
		this.#config = config;
		this.#browser = config.browser ?? launcher();
	}

	workspacePath(sessionRef: string): string | undefined {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionRef)) return undefined;
		const path = resolve(this.#config.workspaceRoot, sessionRef);
		return existsSync(path) ? path : undefined;
	}

	/** 策略不放行的命令不跑；配置加载时已经查过一遍，这里防的是策略后来改了 */
	allowed(command: string, repo: string, tenantId: string): boolean {
		return this.#config.policy.evaluate({ tool: "bash", command }, { repo, team: tenantId }).decision === "allow";
	}

	async checkout(request: Pick<CollectRequest, "repo" | "sessionRef" | "signal"> & { diff: { baseCommit: string; tree: string } }): Promise<Checkout> {
		const source = this.#config.repos[request.repo]?.source;
		const relay = this.#config.relayObjects?.(request.sessionRef);
		const trees = await checkout({
			workspace: resolve(this.#config.workspaceRoot, request.sessionRef), base: request.diff.baseCommit, tree: request.diff.tree, signal: request.signal,
			...(source ? { source } : {}), ...(relay ? { relay } : {}),
		});
		const { boxes } = this.#config;
		if (!boxes) return trees;
		const key = `evidence/${basename(trees.dir)}`;
		const dispose = () => {
			trees.dispose();
			void boxes.existing(key).remove();
		};
		try {
			const { box } = await boxes.open(key, { mounts: [trees.dir] });
			return { ...trees, box, dispose };
		} catch (err) {
			dispose();
			throw err;
		}
	}

	async setup(command: string | undefined, dir: string, signal: AbortSignal, box?: Box): Promise<void> {
		if (!command) return;
		const r = await runCommand(command, dir, { timeoutMs: this.#config.setupTimeoutMs ?? 5 * 60_000, signal, env: { CI: "1" }, box });
		if (r.code !== 0) throw new Error(`准备命令失败（退出码 ${r.code}${r.timedOut ? "，超时" : ""}）：${r.output.trim().slice(-300)}`);
	}

	readFile(sessionRef: string, path: string, maxBytes: number): Promise<Uint8Array | undefined> {
		const root = this.workspacePath(sessionRef);
		return root ? readInside(root, path, maxBytes) : Promise.resolve(undefined);
	}

	collect(request: CollectRequest): Promise<Collected> {
		const turn = this.#queue.then(() => this.#collect(request));
		this.#queue = turn.catch(() => {});
		return turn;
	}

	async #collect(request: CollectRequest): Promise<Collected> {
		const { config, diff, repo, tenantId } = request;
		const out: Collected = { items: [], documents: [], unverified: [], failures: [] };
		const documents = diff.files.filter((f) => DOCUMENT.test(f));
		const code = diff.files.length > documents.length;
		let preview = config.preview && (request.touchesUi || config.preview.always) ? config.preview : undefined;
		let perf = code ? config.perf ?? [] : [];
		if (!preview && perf.length === 0 && documents.length === 0) return out;

		const commands = [...(preview || perf.length ? [config.setup] : []), preview?.command, ...perf.map((p) => p.command)];
		const refused = commands.find((c) => c !== undefined && !this.allowed(c, repo, tenantId));
		if (refused !== undefined) {
			if (preview) out.unverified.push(`${SHOTS_GAP}没有采到：策略不放行配置里的命令`);
			if (perf.length) out.unverified.push("性能对比没有做：策略不放行配置里的命令");
			preview = undefined;
			perf = [];
		}

		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.#config.totalMs ?? 15 * 60_000)]);
		let trees: Checkout;
		try {
			trees = await this.checkout({ ...request, signal });
		} catch (err) {
			if (preview) out.unverified.push(`${SHOTS_GAP}没有采到：检出失败（${why(err)}）`);
			if (perf.length) out.unverified.push(`性能对比没有做：检出失败（${why(err)}）`);
			return out;
		}
		try {
			await this.#documents(trees.after, documents, out);
			if (preview || perf.length) {
				const before = await trees.before();
				const ready = new Map<string, string>();
				for (const dir of [before, trees.after]) {
					try {
						await this.setup(config.setup, dir, signal, trees.box);
					} catch (err) {
						ready.set(dir, why(err));
					}
				}
				if (preview) await this.#shots(preview, before, trees.after, ready, out, signal, trees.box);
				for (const item of perf) await this.#perf(item, before, trees.after, ready, out, signal, trees.box);
			}
		} catch (err) {
			out.unverified.push(`证据没有采全：${request.signal.aborted ? "已中止" : signal.aborted ? "超过总时限" : why(err)}`);
		} finally {
			trees.dispose();
		}
		return out;
	}

	async #documents(root: string, files: string[], out: Collected): Promise<void> {
		for (const path of files.slice(0, MAX_DOCUMENTS)) {
			try {
				const file = join(root, path);
				// 检出的是 git 树：软链接会原样还原，不能顺着读出去
				if (!(await lstat(file)).isFile() || !(await realpath(file)).startsWith(await realpath(root) + sep)) continue;
				const bytes = await readFile(file);
				if (bytes.includes(0)) continue;
				out.documents.push({ path, text: bytes.subarray(0, MAX_DOCUMENT_BYTES).toString("utf8"), truncated: bytes.length > MAX_DOCUMENT_BYTES });
			} catch {
				// 删掉的文件没有正文
			}
		}
	}

	/** 起一份预览，把每个页面 × 视口截下来；键是「页面 + 视口」 */
	async #round(config: PreviewConfig, dir: string, signal: AbortSignal, box?: Box): Promise<Map<string, Shot | string> | "no-browser"> {
		const preview = await startPreview(dir, config, signal, box);
		try {
			const browser = await this.#browser(preview.origin);
			if (!browser) return "no-browser";
			try {
				const shots = new Map<string, Shot | string>();
				for (const path of config.paths) {
					for (const viewport of config.viewports ?? DEFAULT_VIEWPORTS) {
						const key = `${path}\0${size(viewport)}`;
						try {
							shots.set(key, await browser.shoot({ url: preview.urlOf(path), viewport, waitMs: config.waitMs ?? 500, timeoutMs: 30_000 + (config.waitMs ?? 0), signal }));
						} catch (err) {
							signal.throwIfAborted();
							shots.set(key, why(err));
						}
					}
				}
				return shots;
			} finally {
				await browser.close();
			}
		} finally {
			await preview.stop();
		}
	}

	async #shots(config: PreviewConfig, beforeDir: string, afterDir: string, broken: Map<string, string>, out: Collected, signal: AbortSignal, box?: Box): Promise<void> {
		const attempt = async (dir: string): Promise<Map<string, Shot | string> | "no-browser" | { failed: string }> => {
			const reason = broken.get(dir);
			if (reason !== undefined) return { failed: reason };
			try {
				return await this.#round(config, dir, signal, box);
			} catch (err) {
				signal.throwIfAborted();
				return { failed: why(err) };
			}
		};
		const after = await attempt(afterDir);
		if (after === "no-browser") {
			out.unverified.push(`${SHOTS_GAP}没有采到：这台机器上没有可用的浏览器`);
			return;
		}
		const before = await attempt(beforeDir);
		if (before === "no-browser") return;
		if ("failed" in after) {
			const text = `${SHOTS_GAP}没有采到：改动后的版本起不来（${after.failed.slice(0, 200)}）`;
			// 改动前起得来、改动后起不来，多半就是这次改坏的
			if ("failed" in before) out.unverified.push(text);
			else {
				out.failures.push(text);
				out.items.push({ kind: "log", title: "改动后的版本起不来", ok: false, command: config.command, body: after.failed, mediaType: "text/plain; charset=utf-8" });
			}
			return;
		}
		if ("failed" in before) out.unverified.push(`${SHOTS_GAP}只有改动后的：改动前的版本起不来（${before.failed.slice(0, 200)}）`);

		let compared = 0;
		let visible = 0;
		for (const path of config.paths) {
			for (const viewport of config.viewports ?? DEFAULT_VIEWPORTS) {
				const key = `${path}\0${size(viewport)}`;
				const name = `${path}（${size(viewport)}）`;
				const pick = (round: typeof before) => (round instanceof Map ? round.get(key) : undefined);
				const old = pick(before);
				const now = pick(after);
				if (typeof now !== "object") {
					// 改动前打得开、改动后打不开，是坏结果而不只是没采到
					(typeof old === "object" ? out.failures : out.unverified).push(`${SHOTS_GAP}缺一张：${name}改动后${now ? `，${now}` : ""}`);
					continue;
				}
				let diff: ReturnType<typeof comparePng> | undefined;
				if (typeof old === "object") {
					out.items.push(shotItem(old, "before", path, viewport));
					try {
						diff = comparePng(old.png, now.png);
						compared++;
						if (diff.ratio > 0) visible++;
					} catch {
						out.unverified.push(`截图没有比对成功：${name}`);
					}
				} else if (before instanceof Map) out.unverified.push(`${SHOTS_GAP}缺一张：${name}改动前${old ? `，${old}` : ""}`);
				out.items.push(shotItem(now, "after", path, viewport, diff));
				if (now.status >= 400) out.failures.push(`页面 ${path} 改动后返回 ${now.status}`);
				const fresh = now.errors.filter((e) => typeof old !== "object" || !old.errors.includes(e));
				if (fresh.length) out.failures.push(`页面 ${path} 改动后出现脚本错误：${fresh[0]}`);
				if (now.blocked.length) out.unverified.push(`页面 ${path} 会访问外部地址，截图时已拦下：${now.blocked.slice(0, 5).join("、")}`);
			}
		}
		if (compared > 0 && visible === 0) out.unverified.push(`改动前后的 ${compared} 组截图没有可见变化：这次的界面改动可能不在这些页面上`);
	}

	async #perf(config: PerfConfig, beforeDir: string, afterDir: string, broken: Map<string, string>, out: Collected, signal: AbortSignal, box?: Box): Promise<void> {
		const logs: string[] = [];
		const measure = async (dir: string, name: string): Promise<number | string> => {
			const reason = broken.get(dir);
			if (reason !== undefined) return reason;
			if (config.command) {
				const r = await runCommand(config.command, dir, { timeoutMs: this.#config.commandTimeoutMs ?? 10 * 60_000, signal, env: { CI: "1" }, box });
				logs.push(`── ${name}（退出码 ${r.code}）──\n${r.output}`);
				if (r.code !== 0) return `命令失败（退出码 ${r.code}${r.timedOut ? "，超时" : ""}）`;
				if (config.size === undefined) return parseMetric(r.output, config.parse) ?? "输出里没有找到数值";
			}
			const bytes = directoryBytes(await realpath(dir), config.size!);
			logs.push(`── ${name} ──\n${config.size}：${bytes ?? "目录不存在"}${bytes === undefined ? "" : " 字节"}`);
			return bytes ?? `目录 ${config.size} 不存在`;
		};
		const old = await measure(beforeDir, "改动前");
		const now = await measure(afterDir, "改动后");
		if (typeof now === "string") {
			(typeof old === "number" ? out.failures : out.unverified).push(`性能对比「${config.label}」改动后没有结果：${now}`);
			return;
		}
		if (typeof old === "string") out.unverified.push(`性能对比「${config.label}」没有改动前的数：${old}`);
		const { info, ok } = comparePerf(config, typeof old === "number" ? old : undefined, now);
		if (!ok) out.failures.push(`性能变差：${config.label}${info.changePct === undefined ? "" : `（${info.changePct > 0 ? "+" : ""}${info.changePct}%，容差 ${config.tolerancePct}%）`}`);
		out.items.push({
			kind: "perf", title: config.label, ok, perf: info, ...(config.command ? { command: config.command } : {}),
			body: logs.join("\n\n").slice(-LOG_BYTES), mediaType: "text/plain; charset=utf-8",
		});
	}
}

function shotItem(shot: Shot, phase: "before" | "after", path: string, viewport: Viewport, diff?: ReturnType<typeof comparePng>): CollectedItem {
	return {
		kind: "screenshot", phase, body: shot.png, mediaType: "image/png", ok: shot.status < 400,
		title: `${path} · ${size(viewport)}`,
		shot: { path, viewport, ...(diff ? { diffRatio: diff.ratio, ...(diff.changed ? { changed: diff.changed } : {}) } : {}) },
	};
}
