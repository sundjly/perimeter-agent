/**
 * 证据采集的配置与端口（PRD R-3）。编排器只认识这里的类型：
 * 怎么起预览、用哪个浏览器、工作区在哪，都由注入进来的实现决定。
 */
import type { WorkspaceDiff } from "../orchestrator/ports.ts";

export interface Viewport { width: number; height: number }

export interface PreviewConfig {
	/** 可含 {port}；同时经环境变量 PORT、HOST 给出 */
	command: string;
	/** 只能是回环地址 */
	url: string;
	/** 就绪探测的路径，缺省用第一个页面 */
	readyPath?: string;
	paths: string[];
	viewports?: Viewport[];
	/** 页面加载完后再等多久截图 */
	waitMs?: number;
	readyTimeoutMs?: number;
	/** 没碰到界面文件也截图 */
	always?: boolean;
}

export interface PerfConfig {
	id: string;
	label: string;
	/** 性能检查要跑的命令；体积检查里是「先构建」，可省 */
	command?: string;
	/** 内置体积检查：数这个目录里文件的总字节数 */
	size?: string;
	/** 从输出里取数；不给就取最后一个数字 */
	parse?: { regex: string } | { json: string };
	unit: string;
	better: "lower" | "higher";
	tolerancePct: number;
}

export interface EvidenceConfig {
	/** 干净检出之后先跑的命令，如装依赖 */
	setup?: string;
	preview?: PreviewConfig;
	perf?: PerfConfig[];
}

export const DEFAULT_VIEWPORTS: readonly Viewport[] = [{ width: 1280, height: 800 }];

/** 相对图片宽高的比例，0 到 1 */
export interface Region { x: number; y: number; w: number; h: number }

export interface ShotInfo {
	path: string;
	viewport: Viewport;
	/** 改动后的那张才有：与改动前相比变了的像素占比 */
	diffRatio?: number;
	/** 变化落在哪一块 */
	changed?: Region;
}

export interface PerfInfo {
	id: string;
	unit: string;
	before?: number;
	after: number;
	changePct?: number;
	better: "lower" | "higher";
	tolerancePct: number;
}

/** 复现步骤：只存事实，措辞由界面按语言给出 */
export interface ReproInfo {
	repo: string;
	base: string;
	branch: string;
	setup?: string;
	checks: string[];
	preview?: { command: string; urls: string[] };
}

export interface CollectedItem {
	kind: "screenshot" | "perf" | "log";
	title: string;
	ok?: boolean;
	command?: string;
	body: Uint8Array | string;
	mediaType: string;
	phase?: "before" | "after";
	shot?: ShotInfo;
	perf?: PerfInfo;
}

export interface Collected {
	items: CollectedItem[];
	documents: { path: string; text: string; truncated: boolean }[];
	/** 没采到的 */
	unverified: string[];
	/** 采到了，而且结果是坏的 */
	failures: string[];
}

export interface CollectRequest {
	tenantId: string;
	repo: string;
	sessionRef: string;
	config: EvidenceConfig;
	diff: WorkspaceDiff;
	touchesUi: boolean;
	signal: AbortSignal;
}

export interface EvidenceCollector {
	/** 永不因采集失败而抛错：采不到的写进 unverified */
	collect(request: CollectRequest): Promise<Collected>;
	/** 读工作区里的一个文件；不存在、出界、过大、不是普通文件都返回 undefined */
	readFile(sessionRef: string, path: string, maxBytes: number): Promise<Uint8Array | undefined>;
}

/** 关于截图缺失的具体说明都以它开头：有了它就不再重复风险引擎那句笼统的 */
export const SHOTS_GAP = "界面截图";
