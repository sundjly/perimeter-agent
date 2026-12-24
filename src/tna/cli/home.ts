/** 本机模式的家目录（~/.tna）：配置、令牌、数据库、工作区都在里面。 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { type Document, isMap, isSeq, parseDocument, stringify } from "yaml";
import { ts } from "../../../web/tna/i18n.js";
import type { Tuning } from "../agents/pi-keys.ts";
import type { DetectedAgent } from "../agents/detect.ts";
import type { DetectedPreview, DetectedProject } from "./project.ts";

export const TOKEN_ENV = "TNA_LOCAL_TOKEN";
export const DEFAULT_PORT = 8788;
const TENANT = "local";

export interface Home { dir: string; config: string; token: string; keys: string }

export function openHome(env: NodeJS.ProcessEnv = process.env): Home {
	const dir = resolve(env.TNA_HOME ?? join(homedir(), ".tna"));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return { dir, config: join(dir, "config.yaml"), token: join(dir, "token"), keys: join(dir, "keys.json") };
}

/** 登录令牌重启后不变，浏览器里的登录不会失效 */
export function localToken(home: Home): string {
	const saved = existsSync(home.token) ? readFileSync(home.token, "utf8").trim() : "";
	if (saved.length >= 32) return saved;
	const token = randomBytes(24).toString("base64url");
	writeFileSync(home.token, `${token}\n`, { mode: 0o600 });
	chmodSync(home.token, 0o600);
	return token;
}

/** 写临时文件再改名：写到一半断电不会丢掉原来的配置 */
function save(home: Home, text: string): void {
	const temp = `${home.config}.${process.pid}`;
	writeFileSync(temp, text, { mode: 0o600 });
	renameSync(temp, home.config);
}

/** 本机用户名即界面上的身份 */
export const localActor = (): string => userInfo().username || "me";

const HEADER = `# TNA 本机配置，改完重启生效。
# 加仓库：在仓库目录里再运行一次 tna，或照着下面的样子手工添加。
# checks 是系统亲自运行的验收命令；setup 在每个任务的新工作区里先跑一次，用来装依赖。
`;

/** Claude 分得清快慢强弱，其余 agent 用各自登录时选好的模型 */
const TUNING: Record<string, object> = { claude: { model: "sonnet", fastModel: "haiku", planModel: "opus", models: ["opus", "haiku"] } };

/** 写进配置的样子 */
function agentNode(a: DetectedAgent): object {
	const { model, fastModel, models } = a.pi?.tuning ?? {};
	return {
		id: a.id, name: a.name, kind: a.kind, ...(a.pi ? { model, ...(fastModel ? { fastModel } : {}), ...(models?.length ? { models } : {}) } : { command: a.command, ...(a.args.length ? { args: a.args } : {}) }),
		...TUNING[a.id],
	};
}

/** 谁来独立复核；undefined = 交给列表里的其他 agent */
function verifierOf(agents: DetectedAgent[]): object | undefined {
	const [only, ...more] = agents.filter((a) => !a.pi);
	const pi = agents.find((a) => a.pi)?.pi;
	// 一把密钥能调多家模型时，写的和查的用不同的模型
	if (!more.length && pi?.tuning.verifier && (!only || !pi.ambient)) return { agent: "pi", model: pi.tuning.verifier };
	return only?.id === "claude" && !more.length ? { agent: "claude", model: "opus" } : undefined;
}

function projectNode(project: DetectedProject, id: string): object {
	const actor = localActor();
	return {
		id, name: project.name, owners: [actor],
		repos: [{ id, name: project.name, source: project.source, ...(project.setup ? { setup: project.setup } : {}), checks: project.checks }],
		taskTypes: ["feature", "bug-fix", "refactor", "docs", "chore"],
		defaults: { budget: { timeMin: 60, costUsd: 5, interrupts: 3 }, autonomy: "L3" },
		maxAutonomy: "L4",
	};
}

const slug = (name: string): string => name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "project";

export function createConfig(home: Home, agents: DetectedAgent[], project: DetectedProject, port = DEFAULT_PORT): void {
	const [first] = agents;
	const different = verifierOf(agents);
	const models = different ? { models: { verifier: { different } } } : {};
	save(home, ts(HEADER) + stringify({
		server: { host: "127.0.0.1", port },
		db: "tna.sqlite",
		auth: { mode: "demo", tokenEnv: TOKEN_ENV, tenant: TENANT },
		agents: { workspaceRoot: "workspaces", default: first!.id, list: agents.map(agentNode) },
		...models,
		tenants: [{ id: TENANT, admins: [localActor()], projects: [projectNode(project, slug(project.name))] }],
	}));
}

/** 这个仓库登记在哪个项目下 */
export function projectAt(home: Home, root: string): string | undefined {
	const doc = readDoc(home).toJS() as { tenants?: { projects?: { id?: unknown; repos?: { source?: unknown }[] }[] }[] } | null;
	const found = (doc?.tenants?.[0]?.projects ?? []).find((p) => p.repos?.some((r) => typeof r.source === "string" && resolve(home.dir, r.source) === root));
	return found?.id === undefined ? undefined : String(found.id);
}

/** 改一处开关，不动人写的其他内容 */
export function setSandbox(home: Home, on: boolean): void {
	const doc = readDoc(home);
	if (on) doc.setIn(["agents", "sandbox"], "sbx");
	else doc.deleteIn(["agents", "sandbox"]);
	save(home, doc.toString());
}

const readDoc = (home: Home): Document => parseDocument(readFileSync(home.config, "utf8"));

/** 已经登记过就返回 false。只追加，不动人写的内容与注释 */
export function addProject(home: Home, project: DetectedProject): boolean {
	const doc = readDoc(home);
	const projects = doc.getIn(["tenants", 0, "projects"]);
	if (!isSeq(projects)) return false;
	const ids = new Set<string>();
	for (const p of projects.items) {
		if (!isMap(p)) continue;
		ids.add(String(p.get("id")));
		const repos = p.get("repos");
		for (const r of isSeq(repos) ? repos.items : []) {
			if (!isMap(r)) continue;
			ids.add(String(r.get("id")));
			if (typeof r.get("source") === "string" && resolve(home.dir, String(r.get("source"))) === project.source) return false;
		}
	}
	const base = slug(project.name);
	let id = base;
	for (let i = 2; ids.has(id); i++) id = `${base}-${i}`;
	projects.add(doc.createNode(projectNode(project, id)));
	save(home, doc.toString());
	return true;
}

/** 这个仓库在配置里的节点；没登记就是 undefined */
function repoNode(home: Home, doc: Document, source: string) {
	const projects = doc.getIn(["tenants", 0, "projects"]);
	for (const p of isSeq(projects) ? projects.items : []) {
		const repos = isMap(p) ? p.get("repos") : undefined;
		for (const r of isSeq(repos) ? repos.items : []) {
			if (isMap(r) && typeof r.get("source") === "string" && resolve(home.dir, String(r.get("source"))) === source) return r;
		}
	}
	return undefined;
}

export function needsPreview(home: Home, source: string): boolean {
	const repo = repoNode(home, readDoc(home), source);
	return repo !== undefined && !repo.has("preview");
}

export function addPreview(home: Home, source: string, preview: DetectedPreview): void {
	const doc = readDoc(home);
	repoNode(home, doc, source)?.set("preview", doc.createNode(preview));
	save(home, doc.toString());
}

/** 后来才装的 agent 也加进配置；人删掉的不会再加回来：只在 `tna doctor --fix` 时调用 */
export function addAgents(home: Home, agents: DetectedAgent[]): string[] {
	const doc = readDoc(home);
	const list = doc.getIn(["agents", "list"]);
	if (!isSeq(list)) return [];
	const known = new Set(list.items.map((a) => (isMap(a) ? String(a.get("id")) : "")));
	const fresh = agents.filter((a) => !known.has(a.id));
	for (const a of fresh) list.add(doc.createNode(agentNode(a)));
	// 只剩一家时写死的「自己换个模型验证自己」，有了第二家就该让位；环境里碰巧有的密钥不算
	if (fresh.some((a) => !a.pi?.ambient) && isMap(doc.getIn(["models", "verifier", "different"])) && doc.getIn(["models", "verifier", "different", "agent"]) === "claude" && list.items.length > fresh.length) {
		const model = fresh.length === 1 ? fresh[0]!.pi?.tuning.verifier : undefined;
		if (model) doc.setIn(["models", "verifier", "different"], doc.createNode({ agent: "pi", model }));
		else doc.deleteIn(["models"]);
	}
	if (fresh.length) save(home, doc.toString());
	return fresh.map((a) => a.name);
}

/** 又存了一家的密钥：把它的模型加进 pi 的可选项，默认用哪个不动。没有 pi 就返回 false */
export function addPiModels(home: Home, tuning: Tuning): boolean {
	const doc = readDoc(home);
	const list = doc.getIn(["agents", "list"]);
	const pi = isSeq(list) ? list.items.find((a) => isMap(a) && a.get("kind") === "pi" && !a.has("baseUrl")) : undefined;
	if (!isMap(pi)) return false;
	const had = pi.toJS(doc) as { model?: string; models?: string[] };
	const models = [...new Set([...(had.models ?? []), tuning.model, ...(tuning.models ?? [])])].filter((m) => m !== had.model);
	if (models.length > (had.models?.length ?? 0)) {
		pi.set("models", doc.createNode(models));
		save(home, doc.toString());
	}
	return true;
}
