/**
 * 命令要跑的仓库内脚本、SQL 文件与 make / just / npm 目标：找出读哪个文件、取出真正会执行的内容。
 * 内容由调用方读好递进来（这里是纯函数）；读不到的一律当看不出。
 */

/** 仓库相对路径 → 内容 */
export type RepoFiles = ReadonlyMap<string, string>;

export interface ScriptRef {
	kind: "shell" | "code" | "sql" | "make" | "just" | "npm";
	/** 依次尝试的路径 */
	paths: string[];
	target?: string;
}

export const MAX_SCRIPT = 64 * 1024;
export const MAX_SCRIPTS = 20;
const MAX_TARGETS = 10;

const join = (cwd: string, path: string): string => {
	const out: string[] = [];
	for (const part of `${cwd}/${path}`.split("/")) {
		if (part === "..") out.pop();
		else if (part && part !== ".") out.push(part);
	}
	return out.join("/");
};
export const chdir = (cwd: string, to: string | undefined): string => (to && !/^[/~$-]/.test(to) ? join(cwd, to) : cwd);

/** argv[0] 是程序（壳子已经剥掉） */
export function scriptRef(argv: string[], cwd: string): ScriptRef | undefined {
	const prog = argv[0]!.slice(argv[0]!.lastIndexOf("/") + 1);
	const rest = argv.slice(1);
	const plain = rest.filter((a) => !a.startsWith("-") && !a.includes("="));
	const at = (path: string, kind: ScriptRef["kind"]): ScriptRef => ({ kind, paths: [join(cwd, path)] });
	const byName = (path: string): ScriptRef => at(path, /\.(py|js|mjs|cjs|ts|rb|pl|php)$/i.test(path) ? "code" : /\.sql$/i.test(path) ? "sql" : "shell");
	if (/^(sh|bash|zsh|dash|source|\.)$/.test(prog)) return rest.some((a) => /^-[a-z]*[cn]$/.test(a)) || !plain[0] ? undefined : at(plain[0], "shell");
	if (/^(python[\d.]*|node|ruby|perl|php|deno|bun|tsx|ts-node)$/.test(prog)) {
		const file = plain.find((a) => /\.(py|js|mjs|cjs|ts|rb|pl|php)$/i.test(a));
		return file && !rest.some((a) => /^(-c|-e|-m|--eval|--test|--check)$/.test(a)) ? at(file, "code") : undefined;
	}
	if (/^(psql|mysql|mariadb|sqlite3|clickhouse-client)$/.test(prog)) {
		const file = rest.find((a, i) => /^(-f|--file)$/.test(rest[i - 1] ?? "")) ?? rest.find((a) => /\.sql$/i.test(a));
		return file ? at(file, "sql") : undefined;
	}
	const dir = rest.find((a, i) => /^(-C|--prefix|--cwd|--dir)$/.test(rest[i - 1] ?? "")) ?? undefined;
	const from = chdir(cwd, dir);
	const goals = plain.filter((a) => a !== dir);
	if (prog === "make") return { kind: "make", paths: ["Makefile", "makefile", "GNUmakefile"].map((f) => join(from, f)), ...(goals[0] ? { target: goals[0] } : {}) };
	if (prog === "just") return { kind: "just", paths: ["justfile", "Justfile", ".justfile"].map((f) => join(from, f)), ...(goals[0] ? { target: goals[0] } : {}) };
	if (/^(npm|pnpm|yarn|bun)$/.test(prog)) {
		const [first, second] = goals;
		const name = first === "run" || first === "run-script" ? second : /^(test|start)$/.test(first ?? "") ? first : prog === "npm" ? undefined : first;
		return name ? { kind: "npm", paths: [join(from, "package.json")], target: name } : undefined;
	}
	return argv[0]!.includes("/") && !/^[/~$]/.test(argv[0]!) ? byName(argv[0]!) : undefined;
}

/** make / just 目标连同依赖目标的命令行 */
function recipe(text: string, target: string | undefined): string | undefined {
	const rules = new Map<string, { deps: string[]; body: string[] }>();
	let current: { deps: string[]; body: string[] } | undefined;
	for (const line of text.split("\n")) {
		const head = /^([^\s:#=][^:=]*):(?!=)\s*(.*)$/.exec(line);
		if (head) {
			current = { deps: head[2]!.split(/\s+/).filter(Boolean), body: [] };
			for (const name of head[1]!.trim().split(/\s+/)) rules.set(name, current);
		} else if (/^\s+\S/.test(line)) current?.body.push(line.trim().replace(/^[@+-]+/, ""));
		else if (line.trim()) current = undefined;
	}
	const first = target ?? [...rules.keys()].find((n) => !n.startsWith("."));
	if (!first || !rules.has(first)) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	const queue = [first];
	while (queue.length > 0 && seen.size < MAX_TARGETS) {
		const name = queue.shift()!;
		const rule = rules.get(name);
		if (!rule || seen.has(name)) continue;
		seen.add(name);
		queue.push(...rule.deps);
		out.push(...rule.body);
	}
	return out.join("\n");
}

/** 读到并取出了会执行的内容；undefined = 读不到、太大或没有这个目标 */
export function scriptBody(ref: ScriptRef, files: RepoFiles | undefined): { path: string; body: string } | undefined {
	const path = ref.paths.find((p) => files?.has(p));
	const text = path === undefined ? undefined : files!.get(path)!;
	if (text === undefined || text.length > MAX_SCRIPT) return undefined;
	if (ref.kind === "make" || ref.kind === "just") {
		const body = recipe(text, ref.target);
		return body === undefined ? undefined : { path: path!, body };
	}
	if (ref.kind === "npm") {
		try {
			const { scripts = {} } = JSON.parse(text) as { scripts?: Record<string, unknown> };
			const body = [`pre${ref.target}`, ref.target!, `post${ref.target}`].map((n) => (Object.hasOwn(scripts, n) ? String(scripts[n]) : "")).filter(Boolean).join("\n");
			return body ? { path: path!, body } : undefined;
		} catch {
			return undefined;
		}
	}
	// 按 shebang 认出没有后缀的脚本语言
	return { path: path!, body: text };
}

/** 读不到内容时只能看名字：动词直说了要删、要发、要付的才认 */
const DANGEROUS_NAME = /(^|[-_.])(cleanup|purge|wipe|drop|truncate|delete|destroy|nuke|refunds?|payouts?|charge|send|blast|e?mail|sms|broadcast)([-_.]|$)|群发|退款|打款|扣款|清空|删除|销毁|清理/i;
export const dangerousName = (path: string): boolean => !/(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\./i.test(path) && DANGEROUS_NAME.test(path.slice(path.lastIndexOf("/") + 1).replace(/\.\w+$/, ""));
