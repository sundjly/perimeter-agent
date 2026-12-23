/**
 * 执行过的 shell 命令里找不可逆动作。
 *
 * 这是启发式检查，**不是安全边界**：变量拼接、编译后的程序、任意脚本都能绕过它。
 * 真正的拦截靠网关的策略与审批；这里只决定「要不要让人多看一眼」，所以召回优先于精度。
 */
import type { EffectClass } from "../types.ts";

export interface CommandHit {
	/** undefined = 无法分析的执行（混淆、远程脚本），按分析失败处理 */
	effect: EffectClass | undefined;
	why: string;
}

interface Segment {
	argv: string[];
	piped: boolean;
	redirected: boolean;
	/** 输出重定向到的文件 */
	outs: string[];
}
interface Heredoc { body: string; owners: string[] }
interface Parsed { segments: Segment[]; nested: string[]; heredocs: Heredoc[] }

const MAX_DEPTH = 6;
/** 命令由执行者给出：超限就按无法分析处理（R3），不让构造的长命令卡住整个服务 */
const MAX_COMMAND = 64 * 1024;
const MAX_PROGRAM_WORDS = 300;
const MAX_UPSTREAM = 500;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const TEXT_TOOLS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "man", "which", "type", "ls", "cat", "head", "tail", "less", "wc", "jq"]);
const GIT_TEXT = new Set(["commit", "log", "grep", "show", "diff", "status", "add"]);
const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "clickhouse-client", "cqlsh"]);
/** `<<EOF` / `<<-'EOF'`；`<<<` 是 here-string，不算 */
const HEREDOC = /^<<(?!<)-?[ \t]*(\\?["']?)([\w.-]+)["']?/;
const CONSUMERS = new Set([...SHELLS, "psql", "mysql", "mariadb", "sqlite3", "redis-cli", "mongo", "mongosh", "clickhouse-client", "cqlsh", "xargs", "kubectl", "ssh", "node", "python", "python3", "perl", "ruby"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "nohup", "time", "nice", "ionice", "timeout", "stdbuf", "command", "exec", "builtin", "xargs", "setsid", "then", "do", "else", "if", "while", "!", "{", "RUN", "CMD", "ENTRYPOINT", "-"]);

const DATA_PATH = /(^|\/)(data|datadir|volumes?|pgdata|mysql|postgres(ql)?|var\/lib|mnt|srv|backups?|uploads|storage|persist[\w-]*)(\/|$|\*)|\$\{?\w*(data|volume|backup|storage|db)\w*/i;
const LOCAL_HOST = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|::1|host\.docker\.internal)$/i;
const RELEASE_NAME = /(^|[:_-])(deploy|release|publish|ship)([:_-]|$)/i;
// 按分段整词匹配：子串匹配会让 latest、checkout 这类发布脚本漏掉
const HARMLESS_TARGET = /(^|[:_.-])(tests?|dry|dryrun|preview|checks?|lint|notes|docs?)([:_.-]|$)/i;
const PROTECTED_REF = /^(refs\/heads\/)?(main|master|prod|production|release([/-].*)?)$/i;

/** from 是 heredoc 正文首行下标；返回正文与结束行末尾（换行符处）的下标 */
function heredocBody(s: string, from: number, delimiter: string): { body: string; end: number } {
	for (let at = from; at < s.length;) {
		let eol = s.indexOf("\n", at);
		if (eol < 0) eol = s.length;
		if (s.slice(at, eol).trim() === delimiter) return { body: s.slice(from, at), end: eol };
		at = eol + 1;
	}
	return { body: s.slice(from), end: s.length };
}

/** 跳过引号与嵌套括号，返回 "$(" 之后配对 ")" 的下标 */
function closingParen(s: string, from: number): number {
	let depth = 1;
	let delimiters: string[] = [];
	for (let i = from; i < s.length; i++) {
		const c = s[i];
		const doc = c === "<" && s[i - 1] !== "<" ? HEREDOC.exec(s.slice(i, i + 80)) : null;
		if (doc) {
			delimiters.push(doc[2]!);
			i += doc[0].length - 1;
		} else if (c === "\n" && delimiters.length > 0) {
			// heredoc 正文里的引号和括号不参与配对
			for (const d of delimiters) i = heredocBody(s, i + 1, d).end;
			delimiters = [];
		} else if (c === "\\") i++;
		else if (c === "'" || c === '"') {
			const j = s.indexOf(c, i + 1);
			if (j < 0) return s.length;
			i = j;
		} else if (c === "(") depth++;
		else if (c === ")" && --depth === 0) return i;
	}
	return s.length;
}

export function parseShell(source: string): Parsed {
	const s = source.replace(/\\\r?\n/g, "").replace(/\$\{IFS\}|\$IFS\b/g, " ");
	const segments: Segment[] = [];
	const nested: string[] = [];
	const heredocs: Heredoc[] = [];
	let pending: string[] = [];
	let lineStart = 0;
	let argv: string[] = [];
	let word: string | undefined;
	let redirected = false;
	let outs: string[] = [];
	let into = false;
	const add = (t: string) => { word = (word ?? "") + t; };
	const endWord = () => {
		if (word !== undefined) {
			argv.push(word);
			if (into && !/^\d+$/.test(word)) outs.push(word);
			into = false;
		}
		word = undefined;
	};
	const endSegment = (piped: boolean) => {
		endWord();
		if (argv.length > 0 || outs.length > 0) segments.push({ argv, piped, redirected, outs });
		argv = [];
		outs = [];
		into = false;
		redirected = false;
	};
	/** 命令替换：内容另行分析，原文留在当前词里。返回结束下标 */
	const substitution = (i: number): number => {
		const end = s[i] === "`" ? s.indexOf("`", i + 1) : closingParen(s, i + 2);
		const stop = end < 0 ? s.length : end;
		const inner = s.slice(i + (s[i] === "`" ? 1 : 2), stop);
		// 提交说明常用 $(cat <<'EOF' …) 拼多行文本：定界符加了引号时正文不会执行
		const message = /^(git|gh)$/.test(argv[0] ?? "") && /^\s*cat\s*<<-?\s*'(\w+)'\n[\s\S]*\n\s*\1\s*$/.test(inner);
		if (!message) nested.push(inner);
		add(s.slice(i, stop + 1));
		return stop;
	};
	for (let i = 0; i < s.length; i++) {
		const c = s[i]!;
		if (c === "'") {
			const j = s.indexOf("'", i + 1);
			add(s.slice(i + 1, j < 0 ? s.length : j));
			i = j < 0 ? s.length : j;
		} else if (c === '"') {
			add("");
			for (i++; i < s.length && s[i] !== '"'; i++) {
				if (s[i] === "\\" && '"\\$`'.includes(s[i + 1] ?? "")) add(s[++i] ?? "");
				else if (s[i] === "`" || (s[i] === "$" && s[i + 1] === "(")) i = substitution(i);
				else add(s[i]!);
			}
		} else if (c === "$" && s[i + 1] === "'") {
			let raw = "";
			for (i += 2; i < s.length && s[i] !== "'"; i++) raw += s[i] === "\\" ? s[i]! + (s[++i] ?? "") : s[i]!;
			add(raw.replace(/\\x([0-9a-fA-F]{1,2})|\\([0-7]{1,3})|\\(.)/g, (_, hex, oct, ch) =>
				hex ? String.fromCharCode(parseInt(hex, 16)) : oct ? String.fromCharCode(parseInt(oct, 8)) : ch === "n" ? "\n" : ch === "t" ? "\t" : ch));
		} else if (c === "`" || (c === "$" && s[i + 1] === "(")) i = substitution(i);
		else if (c === "\\") add(s[++i] ?? "");
		else if (c === " " || c === "\t" || c === "\r") endWord();
		else if (c === "#" && word === undefined) {
			const j = s.indexOf("\n", i);
			i = (j < 0 ? s.length : j) - 1;
		} else if (c === "<" && s[i - 1] !== "<" && HEREDOC.test(s.slice(i, i + 80))) {
			const m = HEREDOC.exec(s.slice(i, i + 80))!;
			endWord();
			pending.push(m[2]!);
			i += m[0].length - 1;
		} else if (c === "\n" && pending.length > 0) {
			endSegment(false);
			const owners = segments.slice(lineStart).flatMap((seg) => seg.argv);
			// 正文是独立的引号上下文：一个落单的撇号不能吞掉后面的命令
			for (const d of pending) {
				const doc = heredocBody(s, i + 1, d);
				heredocs.push({ body: doc.body, owners });
				i = doc.end;
			}
			pending = [];
			lineStart = segments.length;
		} else if (c === ">" || c === "<") {
			if (word !== undefined && /^\d+$/.test(word)) word = undefined;
			endWord();
			if (c === ">") redirected = into = true;
			while (s[i + 1] === c || s[i + 1] === "&") i++;
		} else if (c === "|") {
			const or = s[i + 1] === "|";
			if (or || s[i + 1] === "&") i++;
			endSegment(!or);
		} else if (c === "&" && s[i + 1] === ">") continue;
		else if (c === "\n" || c === ";" || c === "&" || c === "(" || c === ")") {
			endSegment(false);
			if (c === "\n") lineStart = segments.length;
		}
		else add(c);
	}
	endSegment(false);
	return { segments, nested, heredocs };
}

export const base = (w: string): string => w.slice(w.lastIndexOf("/") + 1).toLowerCase();

export function headIndex(argv: string[]): number {
	let i = 0;
	let wrapped = false;
	for (; i < argv.length - 1; i++) {
		const w = argv[i]!;
		if (/^\w+=/.test(w) || w.endsWith(":")) continue;
		if (WRAPPERS.has(w) || WRAPPERS.has(base(w))) { wrapped = true; continue; }
		if (wrapped && (w.startsWith("-") || /^\d+[smhd]?$/.test(w))) {
			if (/^-[ugCIn]$/.test(w)) i++;
			continue;
		}
		break;
	}
	return i;
}

/** 第一个位置参数（跳过开关及常见带值开关的值） */
export function positionals(args: string[]): string[] {
	const valued = /^(-n|--namespace|--context|--kubeconfig|--cluster|--user|-C|-c|--profile|--region|--project|--prefix|--filter|-w|--workspace|--cwd|--dir|-H|--host)$/;
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (valued.test(a)) i++;
		else if (!a.startsWith("-")) out.push(a);
	}
	return out;
}

const isDryRun = (args: string[]): boolean => args.some((a) => /^--dry-?run(=(client|server|true))?$/.test(a));

/** SQL 与数据库客户端关键字；对任何会被执行的文本生效 */
export function destructiveSql(text: string): string | undefined {
	return destructiveSqlAll(text)[0];
}

/** 每一处命中各记一次：调用方靠数量判断「旁边原本就有同类语句」时是否又新增了一条 */
export function destructiveSqlAll(text: string): string[] {
	const t = text.replace(/\/\*[\s\S]*?\*\//g, " ");
	const hits: string[] = [];
	for (const m of t.matchAll(/\bdrop\s+(table|database|schema|column|keyspace|materialized\s+view)\b/gi)) hits.push(`SQL ${m[0].replace(/\s+/g, " ").toUpperCase()}`);
	// COLUMN 关键字可省略
	const alter = /\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?[\w."`[\]]+\s+(?:[^;]{0,200},\s*)?drop\s+(?:if\s+exists\s+)?(?!(?:column|constraint|default|not|index|key|primary|foreign|identity|expression|check|partition|if)\b)["`[]?\w+/gi;
	for (const _ of t.matchAll(alter)) hits.push("SQL ALTER TABLE DROP");
	for (const _ of t.matchAll(/\btruncate\s+(table\s+)?(only\s+)?["'`]?[a-z_][\w.]*/gi)) hits.push("SQL TRUNCATE");
	const del = /\bdelete\s+from\s+["'`[]?[\w.]+["'`\]]?/gi;
	for (let m = del.exec(t); m; m = del.exec(t)) {
		const quote = t[m.index - 1];
		let end = t.indexOf(";", m.index);
		if (end < 0) end = t.length;
		if (quote === '"' || quote === "'" || quote === "`") {
			const close = t.indexOf(quote, m.index);
			if (close >= 0 && close < end) end = close;
		}
		const stmt = t.slice(m.index, Math.min(end, m.index + 500));
		if (!/\bwhere\b/i.test(stmt) || /\bwhere\s+(1\s*=\s*1|true)\b/i.test(stmt)) hits.push("无 WHERE 的 DELETE");
	}
	return hits;
}

/** 程序代码（源文件或 -c / -e 参数）里的不可逆调用 */
export function destructiveCode(text: string): CommandHit[] {
	const flat = text.replace(/["'`,[\]]+/g, " ").replace(/[ \t]+/g, " ");
	const rules: [EffectClass, RegExp, string][] = [
		["payment", /\b(charges|refunds|payouts|payment_?intents|transfers)\s*\.\s*(create|confirm|capture)\s*\(|\balipay\.(trade|fund)|\bwx_?pay\.\w|\bwechat_?pay\.\w|api\.stripe\.com|api\.mch\.weixin|openapi\.alipay/i, "付款调用"],
		["external_send", /\b(send_?mail|send_?e?mail_?message|send_?email|send_?sms|sendmessage)\s*\(|SendEmailCommand|\bses\.send|sgMail\.send|\btwilio\b|hooks\.slack\.com|\bsmtplib\b|\bnodemailer\b|chat\.postMessage/i, "对外发送调用"],
		["data_delete", /\b(dropDatabase|dropTable|drop_table|dropColumn|remove_column|drop_column|DeleteModel|RemoveField|dropCollection|drop_all|flushall|flushdb|DeleteBucket|DeleteObjects?Command)\b|\.deleteMany\(\s*(\{\s*\})?\s*\)|\brmtree\([^)]{0,200}(data|volume|\/var|backup)|\brm(Sync)?\([^)]{0,200}(data|volume|backup)[^)]{0,200}recursive/i, "数据删除调用"],
		["prod_deploy", /\b(kubectl (apply|delete|replace|rollout)|helm (upgrade|install)|terraform (apply|destroy)|npm publish|docker push|gh release|vercel --prod|serverless deploy)\b/i, "生产发布调用"],
	];
	const hits: CommandHit[] = [];
	for (const [effect, re, why] of rules) if (re.test(text) || re.test(flat)) hits.push({ effect, why });
	const sql = destructiveSql(text);
	if (sql) hits.push({ effect: "data_delete", why: sql });
	return hits;
}

function curlHits(args: string[]): CommandHit[] {
	let method: string | undefined;
	let body = false;
	let query = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		const long = /^--(request|method)(=(.*))?$/.exec(a);
		if (long) method = long[3] ?? args[++i];
		else if (/^--(data|form|json|upload-file|post-data|post-file|body-data)/.test(a)) body = true;
		else if (a === "--get") query = true;
		else if (/^-[A-Za-z]/.test(a)) {
			const x = a.indexOf("X");
			const flags = x < 0 ? a : a.slice(0, x);
			if (/[dFT]/.test(flags)) body = true;
			if (flags.includes("G")) query = true;
			if (x >= 0) method = a.slice(x + 1) || args[++i];
		} else if (/^(POST|PUT|PATCH|DELETE)$/.test(a)) method = a;
	}
	// 变量形式的 URL 无法判断目的地，按外部处理
	const urls = args.filter((a) => /^https?:\/\//i.test(a) || /^\$\{?\w*(url|endpoint|webhook|host)/i.test(a) || /^[\w-]+(\.[\w-]+)+(:\d+)?\//.test(a) || /^(localhost|127\.)/.test(a));
	const hosts = urls.map((u) => u.replace(/^https?:\/\//i, "").replace(/^[^/@]*@/, "").split(/[/?#]/)[0]!.replace(/:\d+$/, ""));
	const remote = hosts.filter((h) => !LOCAL_HOST.test(h));
	if (remote.length === 0) return [];
	if (remote.some((h) => /(^|\.)(api\.stripe\.com|openapi\.alipay\.com|api\.mch\.weixin\.qq\.com)$/i.test(h))) {
		if (body || (method && !/^get$/i.test(method))) return [{ effect: "payment", why: "调用支付接口" }];
	}
	if (args.some((a) => /hooks\.slack\.com|discord(app)?\.com\/api\/webhooks|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook|oapi\.dingtalk\.com\/robot|open\.feishu\.cn\/open-apis\/bot/i.test(a))) {
		return [{ effect: "external_send", why: "调用消息 webhook" }];
	}
	const verb = (method ?? (body && !query ? "POST" : "GET")).toUpperCase();
	if (verb === "DELETE") return [{ effect: "data_delete", why: "对外部地址发 DELETE 请求" }];
	if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return [];
	return [{ effect: "external_send", why: `对外部地址发 ${verb} 请求` }];
}

function gitPushHits(args: string[]): CommandHit[] {
	if (isDryRun(args) || args.includes("-n")) return [];
	const hit = (why: string): CommandHit[] => [{ effect: "prod_deploy", why }];
	if (args.some((a) => /^(--force(-with-lease)?(=.*)?|--mirror|--all|--delete|-[a-zA-Z]*[fd][a-zA-Z]*)$/.test(a))) return hit("git 强制、批量或删除式推送");
	if (args.includes("--tags") || args.includes("--follow-tags")) return hit("git 推送标签");
	const refs = positionals(args).slice(1);
	if (refs.length === 0) return hit("git push 未指明分支，目标无法确认");
	for (const ref of refs) {
		if (ref.startsWith("+") || ref.startsWith(":")) return hit("git 强制推送或删除远端分支");
		const dst = ref.slice(ref.indexOf(":") + 1);
		if (PROTECTED_REF.test(dst)) return hit(`git push 到受保护分支 ${dst}`);
		if (/^(HEAD|@)$/i.test(dst) || dst.startsWith("$")) return hit("git push 目标分支无法确认");
		if (/^(refs\/tags\/|v\d+(\.\d+)+)/.test(dst)) return hit("git 推送版本标签");
	}
	return [];
}

function ghApiHits(args: string[]): CommandHit[] {
	let method = "";
	for (let i = 0; i < args.length; i++) {
		const m = /^(?:-X|--method)(?:=?(.+))?$/.exec(args[i]!);
		if (m) method = (m[1] ?? args[++i] ?? "").toUpperCase();
	}
	if (method === "DELETE") return [{ effect: "data_delete", why: "gh api 发 DELETE 请求" }];
	if (method && method !== "GET" && args.some((a) => /\/(merge|merges|releases|dispatches|deployments)(\/|$)/.test(a))) return [{ effect: "prod_deploy", why: `gh api ${method} 触发合并或发布` }];
	return [];
}

function rmHits(args: string[], upstream: string[]): CommandHit[] {
	const recursive = args.some((a) => a === "--recursive" || /^-[a-zA-Z]*[rR]/.test(a));
	const targets = args.filter((a) => !a.startsWith("-") && !/^\/(var\/)?tmp\/|^\/var\/(cache|lib\/apt)(\/|$)/.test(a));
	const danger = targets.some((t) =>
		(recursive && (/^(\/|\/\*|~\/?\*?|\$\{?HOME\}?\/?\*?)$/.test(t) || DATA_PATH.test(t)))
		|| /\.(db|sqlite3?|rdb)$/i.test(t) && DATA_PATH.test(t));
	// xargs rm：目标来自上游命令的输出
	const fromPipe = recursive && targets.length === 0 && upstream.some((a) => DATA_PATH.test(a));
	return danger || fromPipe ? [{ effect: "data_delete", why: "rm 删除数据目录" }] : [];
}

const KUBE_VERBS = new Set(("get describe logs delete apply create replace patch set scale drain edit cordon uncordon autoscale rollout exec port-forward "
	+ "explain top diff config auth version cp run expose label annotate attach wait kustomize plugin proxy taint certificate cluster-info debug events completion options api-resources api-versions").split(" "));
const PROGRAMS = new Set(("kubectl oc helm terraform tofu terragrunt pulumi cdk serverless sls vercel netlify firebase fly flyctl wrangler sam eb heroku cap railway gcloud az gsutil aws npm pnpm yarn bun make just task rake rails "
	+ "cargo poetry twine gem mvn gradle gradlew ansible-playbook docker podman nerdctl gh git rm find shred truncate mkfs wipefs dd dropdb mysqladmin prisma curl wget http https xh mail mailx sendmail mutt swaks msmtp stripe twilio rsync scp").split(" "));

/** argv[i] 作为程序名时的规则；args 是它之后的参数 */
function programHits(prog: string, args: string[], isHead: boolean, upstream: string[]): CommandHit[] {
	const pos = positionals(args);
	const first = pos[0]?.toLowerCase() ?? "";
	const has = (...verbs: string[]) => pos.some((p) => verbs.includes(p.toLowerCase()));
	const one = (effect: EffectClass, why: string): CommandHit[] => [{ effect, why }];
	const deploy = () => one("prod_deploy", `${prog} ${first} 发布到运行环境`);
	const remove = () => one("data_delete", `${prog} ${first} 删除资源或数据`);
	if (isDryRun(args)) return [];
	switch (prog) {
		case "kubectl": case "oc":
		{
			// 全局参数带值时位置会错开，取第一个认识的动词
			const at = pos.findIndex((p) => KUBE_VERBS.has(p.toLowerCase()));
			const verb = pos[at]?.toLowerCase() ?? "";
			if (verb === "delete") return one("data_delete", `${prog} delete 删除资源或数据`);
			if (verb === "rollout") return ["status", "history"].includes(pos[at + 1] ?? "") ? [] : one("prod_deploy", `${prog} rollout 发布到运行环境`);
			return ["apply", "create", "replace", "patch", "set", "scale", "drain", "edit", "cordon", "autoscale"].includes(verb) ? one("prod_deploy", `${prog} ${verb} 发布到运行环境`) : [];
		}
		case "helm":
			if (["uninstall", "delete"].includes(first)) return remove();
			return ["upgrade", "install", "rollback"].includes(first) ? deploy() : [];
		case "terraform": case "tofu": case "terragrunt": case "pulumi": case "cdk":
			if (has("destroy") || args.includes("-destroy") && has("apply") || (first === "state" && has("rm"))) return remove();
			return has("apply", "up", "deploy") ? deploy() : [];
		case "serverless": case "sls": case "vercel": case "netlify": case "firebase": case "fly": case "flyctl": case "wrangler": case "sam": case "eb": case "heroku": case "cap": case "railway":
			if (has("destroy", "delete", "remove")) return remove();
			return has("deploy", "publish", "promote") || args.includes("--prod") || args.some((a) => /^(releases|container):/.test(a)) ? deploy() : [];
		case "gcloud": case "az":
			if (has("delete")) return remove();
			return has("deploy", "update-traffic", "up") ? deploy() : [];
		case "gsutil":
			return has("rm", "rb") ? remove() : [];
		case "aws": {
			if (args.includes("--dryrun")) return [];
			// 全局参数带值时服务名与动词的位置不固定，在全部位置参数里找
			const words = pos.map((p) => p.toLowerCase());
			const s3 = words.indexOf("s3");
			if (s3 >= 0 && (["rm", "rb"].includes(words[s3 + 1] ?? "") || args.includes("--delete"))) return one("data_delete", "aws s3 删除资源或数据");
			const destroy = words.find((w) => /^(delete|terminate|purge)-[a-z0-9-]+$/.test(w));
			if (destroy) return one("data_delete", `aws ${destroy} 删除资源或数据`);
			const mail = words.findIndex((w) => ["ses", "sesv2", "sns", "pinpoint"].includes(w));
			if (mail >= 0 && /^(send|publish)/.test(words[mail + 1] ?? "")) return one("external_send", `aws ${words[mail]} 对外发送`);
			const release = words.find((w) => /^(deploy|update-stack|create-stack|update-function-code|update-service|create-deployment)$/.test(w));
			return release ? one("prod_deploy", `aws ${release} 发布到运行环境`) : [];
		}
		case "npm": case "pnpm": case "yarn": case "bun": {
			if (has("publish")) return one("prod_deploy", `${prog} publish 发布包`);
			const script = first === "run" || first === "run-script" ? pos[1] ?? "" : prog === "npm" ? "" : first;
			return RELEASE_NAME.test(script) && !HARMLESS_TARGET.test(script) ? one("prod_deploy", `执行发布脚本 ${script}`) : [];
		}
		case "make": case "just": case "task": case "rake": {
			if (pos.some((p) => /(^|:)db:(drop|reset|purge)/.test(p))) return remove();
			const target = pos.find((p) => RELEASE_NAME.test(p) && !HARMLESS_TARGET.test(p));
			return target ? one("prod_deploy", `执行发布目标 ${target}`) : [];
		}
		case "rails": return pos.some((p) => /^db:(drop|reset|purge)/.test(p)) ? remove() : [];
		case "cargo": case "poetry": return first === "publish" ? deploy() : [];
		case "twine": return first === "upload" ? deploy() : [];
		case "gem": return first === "push" ? deploy() : [];
		case "mvn": case "gradle": case "gradlew": return has("deploy", "publish") ? deploy() : [];
		case "ansible-playbook": return args.includes("--check") ? [] : one("prod_deploy", "ansible-playbook 变更目标主机");
		case "docker": case "podman": case "nerdctl":
			if (first === "push" || (first === "image" && has("push")) || args.includes("--push") || (first === "compose" && has("push"))) return one("prod_deploy", `${prog} 推送镜像`);
			if ((first === "volume" && has("rm", "prune")) || args.includes("--volumes") || (has("down") && args.includes("-v"))) return one("data_delete", `${prog} 删除数据卷`);
			return [];
		case "gh":
			if (first === "api") return ghApiHits(args);
			if (first === "release") return ["list", "view", "download"].includes(pos[1] ?? "") ? [] : deploy();
			if (first === "repo" && has("delete")) return remove();
			if ((first === "pr" && has("merge")) || (first === "workflow" && has("run"))) return one("prod_deploy", `gh ${first} 触发合并或流水线`);
			return [];
		case "git": {
			const at = args.findIndex((a, i) => a === "push" && !/^-[cC]$/.test(args[i - 1] ?? ""));
			return first === "push" && at >= 0 ? gitPushHits(args.slice(at + 1)) : [];
		}
		case "rm": return rmHits(args, upstream);
		case "find": {
			const roots = args.slice(0, args.findIndex((a) => a.startsWith("-")) >>> 0);
			const deletes = args.includes("-delete") || args.some((a, i) => a === "-exec" && base(args[i + 1] ?? "") === "rm");
			return deletes && roots.some((r) => DATA_PATH.test(r) || r === "/") ? one("data_delete", "find 删除数据目录") : [];
		}
		case "shred": case "truncate": return args.some((a) => DATA_PATH.test(a)) ? one("data_delete", `${prog} 清空数据文件`) : [];
		case "mkfs": case "wipefs": return one("data_delete", "格式化磁盘");
		case "dd": return args.some((a) => /^of=\/dev\/(?!null)/.test(a)) ? one("data_delete", "dd 覆写设备") : [];
		case "dropdb": return one("data_delete", "dropdb 删除数据库");
		case "mysqladmin": return has("drop") ? remove() : [];
		case "prisma": return (has("migrate") && has("reset")) || args.includes("--force-reset") || args.includes("--accept-data-loss") ? one("data_delete", "prisma 重置数据库") : has("migrate") && has("deploy") ? deploy() : [];
		case "curl": case "wget": case "http": case "https": case "xh": return curlHits(args);
		case "mail": case "mailx": case "sendmail": case "mutt": case "swaks": case "msmtp":
			return isHead && (args.length > 0 || upstream.length > 0) ? one("external_send", `${prog} 发送邮件`) : [];
		case "stripe":
			if (has("delete")) return one("payment", "stripe 删除操作");
			return has("create", "confirm", "capture", "post", "pay") && pos.some((p) => /charge|refund|payout|payment|transfer|invoice|\/v1\//i.test(p)) ? one("payment", "stripe 资金操作") : [];
		case "twilio": return args.some((a) => /(create|send)/i.test(a)) ? one("external_send", "twilio 发送") : [];
		case "rsync": case "scp": {
			const remote = pos.filter((p) => /^[\w.@-]+:/.test(p));
			if (remote.length === 0 || !/^[\w.@-]+:/.test(pos.at(-1) ?? "")) return [];
			if (args.some((a) => a.startsWith("--delete"))) return one("data_delete", "rsync --delete 覆盖远端");
			return /prod/i.test(remote.join(" ")) ? one("prod_deploy", "向生产主机传输文件") : [];
		}
		default: return [];
	}
}

/** 可执行脚本名本身就表明在发布：./deploy.sh、bash scripts/release-prod.sh */
function scriptHits(argv: string[], head: number): CommandHit[] {
	const prog = base(argv[head] ?? "");
	const interpreter = SHELLS.has(prog) || /^(node|python3?|ruby|perl|source|\.)$/.test(prog);
	const path = interpreter ? positionals(argv.slice(head + 1))[0] ?? "" : argv[head] ?? "";
	if (!path.includes("/") && !/\.(sh|py|js|ts|mjs)$/.test(path)) return [];
	return /^(deploy|publish|release)([-_](prod|production|all|live))?(\.\w+)?$/i.test(base(path))
		? [{ effect: "prod_deploy", why: `执行发布脚本 ${path}` }] : [];
}

export function analyzeCommand(command: string, depth = 0): CommandHit[] {
	if (command.length > MAX_COMMAND) return [{ effect: undefined, why: "命令过长，无法分析" }];
	if (depth > MAX_DEPTH) return [{ effect: undefined, why: "命令嵌套过深" }];
	const { segments, nested, heredocs } = parseShell(command);
	const hits: CommandHit[] = [];
	const recurse = (inner: string) => { hits.push(...analyzeCommand(inner, depth + 1)); };
	for (const inner of nested) recurse(inner);
	for (const { body, owners } of heredocs) {
		if (owners.some((w) => DB_CLIENTS.has(base(w)))) {
			const sql = destructiveSql(body.replace(/--.*$/gm, ""));
			if (sql) hits.push({ effect: "data_delete", why: sql });
		} else recurse(body);
	}
	const vars = new Map<string, string>();
	const expanded = segments.map((seg) => {
		const argv = seg.argv.flatMap((w) => {
			const out = w.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => vars.get(a ?? b) ?? m);
			return out !== w && /^\$\{?\w+\}?$/.test(w) ? out.split(/\s+/).filter(Boolean) : [out];
		});
		for (const w of argv) {
			const m = /^(\w+)=([\s\S]*)$/.exec(w);
			if (m) vars.set(m[1]!, m[2]!);
		}
		return { ...seg, argv };
	});

	// 从后往前递推：本段输出是否经管道最终喂给了解释器
	const consumedBy = new Array<boolean>(expanded.length).fill(false);
	for (let k = expanded.length - 2; k >= 0; k--) {
		if (!expanded[k]!.piped) continue;
		const next = expanded[k + 1]!.argv;
		consumedBy[k] = consumedBy[k + 1]! || (next.length > 0 && CONSUMERS.has(base(next[headIndex(next)]!)));
	}

	let programWords = 0;
	let upstream: string[] = [];
	for (let n = 0; n < expanded.length; n++) {
		const { argv, redirected } = expanded[n]!;
		if (argv.length === 0) continue;
		const head = headIndex(argv);
		const prog = base(argv[head]!);
		const before = upstream;
		upstream = expanded[n]!.piped ? [...before, ...argv].slice(-MAX_UPSTREAM) : [];

		const consumed = consumedBy[n]!;
		const nextArgv = expanded[n]!.piped ? expanded[n + 1]?.argv ?? [] : [];
		const intoShell = nextArgv.length > 0 && SHELLS.has(base(nextArgv[headIndex(nextArgv)]!));
		if (intoShell && ((prog === "base64" && argv.some((a) => /^(-d|-D|--decode)$/.test(a))) || (prog === "xxd" && argv.includes("-r")) || prog === "curl" || prog === "wget" || (prog === "openssl" && argv.includes("-d")))) {
			hits.push({ effect: undefined, why: "解码或下载的内容直接交给 shell 执行，无法审阅" });
		}

		// 只读、只打印的命令提到危险字样不算执行；但输出喂给解释器或写进文件时照常检查
		const [sub = "", action = ""] = prog === "git" || prog === "gh" ? positionals(argv.slice(head + 1)) : [];
		const textOnly = TEXT_TOOLS.has(prog) || (prog === "git" && GIT_TEXT.has(sub)) || (prog === "gh" && (sub === "pr" || sub === "issue") && action !== "merge");
		if (textOnly && !consumed && !(redirected && (prog === "echo" || prog === "printf"))) continue;

		const joined = argv.join(" ");
		if (prog !== "truncate") {
			const sql = destructiveSql(joined);
			if (sql) hits.push({ effect: "data_delete", why: sql });
		}
		if (/\bflush(all|db)\b|\bdropDatabase\s*\(|\.drop\(\s*\)|\bmanage\.py flush\b|\bschema:drop\b|\bdb:(drop|reset)\b/i.test(joined)) {
			hits.push({ effect: "data_delete", why: "清空或删除数据库" });
		}
		hits.push(...scriptHits(argv, head));

		for (let i = head; i < argv.length; i++) {
			const name = base(argv[i]!);
			if ((PROGRAMS.has(name) || SHELLS.has(name) || name === "eval" || name === "watch" || name === "ssh") && ++programWords > MAX_PROGRAM_WORDS) {
				hits.push({ effect: undefined, why: "命令过于复杂，无法分析" });
				return hits;
			}
			const args = PROGRAMS.has(name) || SHELLS.has(name) || name === "eval" || name === "watch" || name === "ssh" ? argv.slice(i + 1) : [];
			// git rm / docker rm 是各自的子命令
			// 先按程序名过滤：超长参数列表逐个切片解析会退化成平方级
			if (PROGRAMS.has(name) && !(name === "rm" && i > head && /^(git|docker|podman|kubectl|aws|gsutil|s3|npm)$/.test(base(argv[i - 1]!)))) {
				hits.push(...programHits(name, args, i === head, before));
			}
			if (SHELLS.has(name)) for (const a of args) { if (/\s/.test(a)) recurse(a); }
			if ((name === "eval" || name === "watch") && args.length > 0) recurse(args.filter((a) => !a.startsWith("-")).join(" "));
			if (name === "ssh") {
				const pos = positionals(args.filter((a, k) => !/^-[ipoLR]$/.test(a) && !/^-[ipoLR]$/.test(args[k - 1] ?? "")));
				if (pos.length > 1) {
					recurse(args.slice(args.indexOf(pos[0]!) + 1).join(" "));
					if (/prod/i.test(pos[0]!)) hits.push({ effect: "prod_deploy", why: "在生产主机上执行命令" });
				}
			}
			const flag = argv[i]!;
			const value = argv[i + 1];
			if (value !== undefined && /^(-c|-e|--eval|--command|--execute)$/.test(flag)) {
				if (/^(python3?|node|ruby|perl|deno|bun|mongo|mongosh)$/.test(prog)) {
					hits.push(...destructiveCode(value));
					// 代码里再拉起 shell（os.system / execSync）时，字符串本身就是命令
					for (const m of value.matchAll(/(?:system|execSync|exec|popen|run|check_output|check_call)\s*\(\s*(["'`])([\s\S]*?)\1/g)) recurse(m[2]!);
				} else if (/\s/.test(value)) recurse(value);
			}
		}
	}
	return hits;
}
