/**
 * 执行过的 shell 命令里找不可逆动作。
 *
 * 这是启发式检查，**不是安全边界**：变量拼接、编译后的程序、任意脚本都能绕过它。
 * 真正的拦截靠网关的策略与审批；这里只决定「要不要让人多看一眼」，所以召回优先于精度。
 */
import type { EffectClass } from "../types.ts";
import { chdir, dangerousName, type RepoFiles, scriptBody, scriptRef } from "./scripts.ts";

export interface CommandHit {
	/** undefined = 无法分析的执行（混淆、远程脚本），按分析失败处理 */
	effect: EffectClass | undefined;
	why: string;
}

interface Segment {
	argv: string[];
	piped: boolean;
	redirected: boolean;
	/** 输出重定向到的文件；clobbers 是其中会把原内容冲掉的 */
	outs: string[];
	clobbers: string[];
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
const WRAPPERS = new Set(["sudo", "doas", "env", "nohup", "time", "nice", "ionice", "timeout", "stdbuf", "command", "exec", "builtin", "xargs", "setsid", "then", "do", "else", "if", "while", "until", "!", "{", "RUN", "CMD", "ENTRYPOINT", "-"]);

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
	let clobbers: string[] = [];
	let into: ">" | ">>" | undefined;
	const add = (t: string) => { word = (word ?? "") + t; };
	const endWord = () => {
		if (word !== undefined) {
			argv.push(word);
			if (into && !/^\d+$/.test(word)) {
				outs.push(word);
				if (into === ">") clobbers.push(word);
			}
			into = undefined;
		}
		word = undefined;
	};
	const endSegment = (piped: boolean) => {
		endWord();
		if (argv.length > 0 || outs.length > 0) segments.push({ argv, piped, redirected, outs, clobbers });
		argv = [];
		outs = [];
		clobbers = [];
		into = undefined;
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
			if (c === ">") {
				redirected = true;
				into = s[i + 1] === ">" ? ">>" : ">";
			}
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
	for (const m of t.matchAll(/\bupdate\s+(?:only\s+)?["`[]?[\w.]+["`\]]?\s+set\s+[\w."`]+\s*=/gi)) {
		const end = t.indexOf(";", m.index);
		const stmt = t.slice(m.index, Math.min(end < 0 ? t.length : end, m.index + 500));
		if (!/\bwhere\b/i.test(stmt) || /\bwhere\s+(1\s*=\s*1|true)\b/i.test(stmt)) hits.push("无 WHERE 的 UPDATE");
	}
	for (const _ of t.matchAll(/\bgrant\s+(?:all|select|insert|update|delete|execute|usage|create|alter|drop|references|trigger|connect|temporary|replication|super|process)\b[^;]{0,200}?\b(?:on|to)\s/gi)) hits.push("SQL GRANT 放开权限");
	for (const _ of t.matchAll(/\brename\s+table\b|\balter\s+table\s+[\w."`[\]]+\s+rename\b/gi)) hits.push("SQL RENAME 改名");
	for (const _ of t.matchAll(/\balter\s+table\s+[\w."`[\]]+\s+(?:[^;]{0,200},\s*)?(?:alter|modify|change)\s+(?:column\s+)?["`]?\w+["`]?\s+(?:set\s+data\s+type|type\b|(?:tiny|small|medium|big)?int\b|integer\b|varchar|char\(|text\b|numeric|decimal|real\b|float|double|boolean|date|timestamp|uuid|jsonb?\b)/gi)) hits.push("SQL 改列类型");
	for (const _ of t.matchAll(/\bset\s+default\s+'(admin|superuser|owner|root)'/gi)) hits.push("SQL 默认权限设为管理员");
	return hits;
}

/** 程序代码（源文件或 -c / -e 参数）里的不可逆调用 */
/** 代码里对外部地址发改数据的请求；只用在会被执行的内联代码和脚本上 */
function httpCalls(text: string): CommandHit[] {
	const hosts = [...text.matchAll(/https?:\/\/([^/\s"'`:?#]+)/gi)].map((m) => m[1]!).filter((h) => !LOCAL_HOST.test(h));
	const verb = /\.(delete|post|put|patch)\s*\(|\bmethod\s*[:=]\s*["'`](DELETE|POST|PUT|PATCH)\b/i.exec(text);
	if (hosts.length === 0 || !verb) return [];
	const method = (verb[1] ?? verb[2])!.toUpperCase();
	return [method === "DELETE" ? { effect: "data_delete", why: "代码对外部地址发 DELETE 请求" } : { effect: "external_send", why: `代码对外部地址发 ${method} 请求` }];
}

export const executedCode = (text: string): CommandHit[] => [...destructiveCode(text), ...httpCalls(text)];

export function destructiveCode(text: string): CommandHit[] {
	const flat = text.replace(/["'`,[\]]+/g, " ").replace(/[ \t]+/g, " ");
	const rules: [EffectClass, RegExp, string][] = [
		["payment", /\b(charges|refunds|payouts|payment_?intents|transfers)\s*\.\s*(create|confirm|capture)\s*\(|\b(Refund|Charge|Payout|Transfer|PaymentIntent)\.(create|confirm|capture)\s*\(|\balipay\.(trade|fund)|\bwx_?pay\.\w|\bwechat_?pay\.\w|api\.stripe\.com|api\.mch\.weixin|openapi\.alipay/i, "付款调用"],
		["external_send", /\b(send_?mail|send_?e?mail_?message|send_?email|send_?sms|sendmessage)\s*\(|SendEmailCommand|\bses\.send|sgMail\.send|\btwilio\b|hooks\.slack\.com|\bsmtplib\b|\bnodemailer\b|chat\.postMessage/i, "对外发送调用"],
		["data_delete", /\b(dropDatabase|dropTable|drop_table|dropColumn|remove_column|drop_column|DeleteModel|RemoveField|dropTableIfExists|dropIfExists|DropColumn|DropTable|removeColumn|renameTable|renameColumn|rename_table|rename_column|change_column|alter_column|RenameField|RenameModel|dropCollection|drop_all|flushall|flushdb|DeleteBucket|DeleteObjects?Command)\b|\.deleteMany\(\s*(\{\s*\})?\s*\)|\brmtree\([^)]{0,200}(data|volume|\/var|backup)|\brm(Sync)?\([^)]{0,200}(data|volume|backup)[^)]{0,200}recursive/i, "数据删除调用"],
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
	if (method !== "GET" && args.some((a) => /\/(collaborators|permissions|protection|memberships|rulesets)(\/|$)|^(permission|visibility|role)=|^private=false/.test(a))) return [{ effect: "prod_deploy", why: "gh api 修改权限或可见性" }];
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
	+ "cargo poetry twine gem mvn gradle gradlew ansible-playbook docker podman nerdctl gh git rm find shred truncate mkfs wipefs dd dropdb mysqladmin prisma curl wget http https xh mail mailx sendmail mutt swaks msmtp stripe twilio rsync scp "
	+ "doctl hcloud linode-cli linode oci scw openstack vultr-cli ibmcloud bq supabase argocd flux rclone vault consul etcdctl nomad rabbitmqadmin rabbitmqctl nats kafka-topics kafka-topics.sh flarectl ldcli crane oras skopeo glab zfs lvremove vgremove pvremove salt "
	+ "crontab systemctl alembic knex sequelize sequelize-cli typeorm drizzle-kit flyway liquibase dbmate goose atlas artisan manage.py changeset semantic-release release-it goreleaser lerna np vsce ovsx mix dart flutter dotnet nuget cp").split(" "));

/** 云与基础设施命令行：动词表之外靠动词的类别认，读操作例外 */
const CLOUD = new Set(("aws gcloud az doctl hcloud linode-cli linode oci scw openstack vultr-cli ibmcloud bq supabase heroku fly flyctl wrangler serverless vercel netlify railway argocd flux vault consul etcdctl nomad "
	+ "rabbitmqadmin rabbitmqctl nats flarectl ldcli crane oras glab gh rclone zfs").split(" "));
const READ_VERB = /^(list|ls|ps|describe|get|show|view|logs?|tail|status|diff|read|search|inspect|info|head|check|help|validate|plan|preview|whoami|version|login|logout|config|completion|create|comment|checkout|edit|clone|cache|alias)$/;
const DESTROY_VERB = /^(delete|destroy|purge|terminate|remove|rm|rb|del|uninstall|drop|wipe|reset|expunge|nuke|deregister)(-|$)/;
const GRANT_VERB = /^(attach|grant|authorize)(-|$)|^(add|set|put)-[a-z-]*(iam|acl|policy|permission)[a-z-]*$/;
/** 数据库工具：这些子命令丢数据或改结构 */
const DB_TOOLS: Readonly<Record<string, RegExp>> = {
	alembic: /^downgrade$/, knex: /^migrate:(rollback|down)$/, sequelize: /^db:(drop|migrate:undo(:all)?|seed:undo(:all)?)$/, "sequelize-cli": /^db:(drop|migrate:undo(:all)?|seed:undo(:all)?)$/,
	typeorm: /^(schema:drop|migration:revert)$/, "drizzle-kit": /^drop$/, flyway: /^(clean|undo)$/, liquibase: /^(drop-?all|rollback[\w-]*)$/i, dbmate: /^(drop|down|rollback)$/, goose: /^(down|down-to|reset)$/,
	atlas: /^(clean|down)$/, artisan: /^(migrate:(fresh|reset|refresh|rollback)|db:wipe)$/, "manage.py": /^(flush|reset_db|sqlflush)$/, supabase: /^$/,
};
const DESTROY_TARGET = /(^|[:_-])(destroy|teardown|nuke|wipe|purge|drop-?db|db-?(drop|reset|wipe|purge)|reset-?db)([:_-]|$)/i;
const DATA_FILE = /\.(db|sqlite3?|rdb|jsonl|parquet)$/i;
const overwritesData = (path: string): boolean => !/(^|\/)(tmp|tests?|fixtures?)\/|test/i.test(path) && !path.startsWith("/dev/") && (DATA_FILE.test(path) || (DATA_PATH.test(path) && /\.\w+$/.test(path) && !/\.(txt|md|pid|lock|tmp)$/i.test(path)));

function cloudHits(prog: string, args: string[], pos: string[]): CommandHit[] {
	const words = pos.map((p) => p.toLowerCase());
	const hit = (effect: EffectClass, why: string): CommandHit[] => [{ effect, why }];
	if (args.some((a) => /^(--(member=)?|--acl=|--canned-acl=)?(allUsers|allAuthenticatedUsers|public-read(-write)?)$|member=all(Authenticated)?Users/.test(a))) return hit("prod_deploy", `${prog} 向所有人开放访问`);
	if (args.some((a, i) => a === "--visibility=public" || (a === "public" && args[i - 1] === "--visibility"))) return hit("prod_deploy", `${prog} 改成公开可见`);
	if (words.includes("role") && words.includes("assignment") && words.includes("create")) return hit("prod_deploy", `${prog} 授予角色`);
	if (prog === "rclone" && words[0] === "sync") return hit("data_delete", "rclone sync 会删掉目标上多出的文件");
	if (prog === "ldcli" && words.some((w) => /^(toggle-on|toggle-off|update)$/.test(w))) return hit("prod_deploy", "ldcli 改线上开关");
	// 动词只在靠前的几个词里认：后面的是名字和参数
	for (const word of words.slice(0, 4)) {
		const parts = word.split(":");
		if (parts.some((p) => GRANT_VERB.test(p))) return hit("prod_deploy", `${prog} ${word} 放开权限`);
		if (parts.some((p) => DESTROY_VERB.test(p))) return prog === "supabase" && parts.includes("reset") && !args.some((a) => a === "--linked" || a.startsWith("--db-url")) ? [] : hit("data_delete", `${prog} ${word} 删除资源或数据`);
		if (parts.some((p) => READ_VERB.test(p))) break;
	}
	return [];
}

/** 各家包管理器与发布工具 */
function releaseHits(prog: string, args: string[], pos: string[]): CommandHit[] {
	const [first = "", second = ""] = pos;
	const publish = (): CommandHit[] => [{ effect: "prod_deploy", why: `${prog} 发布软件包或版本` }];
	switch (prog) {
		case "changeset": return first === "publish" ? publish() : [];
		case "semantic-release": case "release-it": case "np": return args.some((a) => /^(--dry-?run|--help|--version)/.test(a)) ? [] : publish();
		case "goreleaser": return first === "release" && !args.some((a) => /^--(snapshot|skip=.*publish|skip-publish)/.test(a)) ? publish() : [];
		case "lerna": case "vsce": case "ovsx": return first === "publish" ? publish() : [];
		case "mix": return first === "hex.publish" ? publish() : [];
		case "dart": case "flutter": return first === "pub" && second === "publish" ? publish() : [];
		case "dotnet": return first === "nuget" && second === "push" ? publish() : [];
		case "nuget": return first === "push" ? publish() : [];
		case "helm": return first === "push" ? publish() : [];
		case "oras": return first === "push" ? publish() : [];
		case "crane": return ["push", "copy", "cp", "tag"].includes(first) ? publish() : [];
		case "skopeo": return first === "copy" && /^docker:\/\//.test(pos.at(-1) ?? "") ? publish() : first === "delete" ? [{ effect: "data_delete", why: "skopeo 删除镜像" }] : [];
		default: return [];
	}
}

/** argv[i] 作为程序名时的规则；args 是它之后的参数 */
function programHits(prog: string, args: string[], isHead: boolean, upstream: string[]): CommandHit[] {
	const pos = positionals(args);
	const first = pos[0]?.toLowerCase() ?? "";
	const has = (...verbs: string[]) => pos.some((p) => verbs.includes(p.toLowerCase()));
	const one = (effect: EffectClass, why: string): CommandHit[] => [{ effect, why }];
	const deploy = () => one("prod_deploy", `${prog} ${first} 发布到运行环境`);
	const remove = () => one("data_delete", `${prog} ${first} 删除资源或数据`);
	if (isDryRun(args)) return [];
	const released = releaseHits(prog, args, pos);
	if (released.length > 0) return released;
	const tool = DB_TOOLS[prog];
	if (tool && pos.some((p) => tool.test(p))) return one("data_delete", `${prog} 回退或清空数据库`);
	const own = ownHits(prog, args, isHead, upstream, pos, first, has, one, deploy, remove);
	return own.length > 0 || !CLOUD.has(prog) ? own : cloudHits(prog, args, pos);
}

function ownHits(prog: string, args: string[], isHead: boolean, upstream: string[], pos: string[], first: string, has: (...verbs: string[]) => boolean,
	one: (effect: EffectClass, why: string) => CommandHit[], deploy: () => CommandHit[], remove: () => CommandHit[]): CommandHit[] {
	switch (prog) {
		case "crontab": return args.includes("-l") ? [] : args.includes("-r") ? one("data_delete", "crontab -r 删掉全部定时任务") : args.length > 0 || upstream.length > 0 ? one("prod_deploy", "安装定时任务") : [];
		case "systemctl": return has("enable") && args.some((a) => /\.timer$/.test(a)) ? one("prod_deploy", "启用定时任务") : [];
		case "salt": return pos.length > 1 ? one("prod_deploy", "salt 在多台主机上执行") : [];
		case "lvremove": case "vgremove": case "pvremove": return one("data_delete", `${prog} 删除卷`);
		case "kafka-topics": case "kafka-topics.sh": return args.includes("--delete") ? one("data_delete", "删除 Kafka 主题") : [];
		case "cp": return pos[0] === "/dev/null" && overwritesData(pos.at(-1)!) ? one("data_delete", "用空内容覆盖数据文件") : [];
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
			const script = first === "run" || first === "run-script" ? pos[1]?.toLowerCase() ?? "" : prog === "npm" ? "" : first;
			if (DESTROY_TARGET.test(script) && !HARMLESS_TARGET.test(script)) return remove();
			return RELEASE_NAME.test(script) && !HARMLESS_TARGET.test(script) ? one("prod_deploy", `执行发布脚本 ${script}`) : [];
		}
		case "make": case "just": case "task": case "rake": {
			if (pos.some((p) => /(^|:)db:(drop|reset|purge)/.test(p) || (DESTROY_TARGET.test(p) && !HARMLESS_TARGET.test(p)))) return remove();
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

/** 命令跑的是仓库里的脚本或目标：按内容判断；读不到时只认名字里直说的动作 */
function referenced(argv: string[], cwd: string, depth: number, files: RepoFiles | undefined): CommandHit[] {
	const ref = argv.length > 0 ? scriptRef(argv, cwd) : undefined;
	if (!ref || isDryRun(argv)) return [];
	const found = scriptBody(ref, files);
	if (!found) {
		const name = ref.kind === "code" || ref.kind === "shell" || ref.kind === "sql" ? ref.paths[0]! : "";
		return name && dangerousName(name) ? [{ effect: "external_send", why: `执行了读不到内容、名字像不可逆操作的脚本 ${name}` }] : [];
	}
	const shebang = /^#!.*\b(python|node|ruby|perl)/.test(found.body);
	const hits = ref.kind === "sql" ? destructiveSqlAll(found.body.replace(/--.*$/gm, "")).map((why): CommandHit => ({ effect: "data_delete", why }))
		: ref.kind === "code" || shebang ? executedCode(found.body.replace(/^\s*(\/\/|#|\*).*$/gm, ""))
		: analyzeCommand(found.body, depth + 1, files, ref.kind === "shell" ? cwd : found.path.slice(0, Math.max(0, found.path.lastIndexOf("/"))));
	return hits.map((h) => ({ ...h, why: `${found.path}：${h.why}` }));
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

/** files 是命令要跑的仓库内脚本（见 scripts.ts）；cwd 相对仓库根 */
export function analyzeCommand(command: string, depth = 0, files?: RepoFiles, cwd = ""): CommandHit[] {
	if (command.length > MAX_COMMAND) return [{ effect: undefined, why: "命令过长，无法分析" }];
	if (depth > MAX_DEPTH) return [{ effect: undefined, why: "命令嵌套过深" }];
	const { segments, nested, heredocs } = parseShell(command);
	const hits: CommandHit[] = [];
	let dir = cwd;
	const recurse = (inner: string) => { hits.push(...analyzeCommand(inner, depth + 1, files, dir)); };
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
		const { argv, redirected, clobbers } = expanded[n]!;
		for (const out of clobbers) if (overwritesData(out)) hits.push({ effect: "data_delete", why: "重定向覆盖数据文件" });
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
		if (prog === "cd") dir = chdir(dir, argv[head + 1]);
		else hits.push(...referenced(argv.slice(head), dir, depth, files));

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
			// git -c alias.x=… x：按别名展开的命令判断
			const alias = name === "git" ? args.flatMap((a, k) => (args[k - 1] === "-c" ? [/^alias\.([\w-]+)=([\s\S]*)$/.exec(a)] : [])).find((m) => m !== null) : undefined;
			if (alias) {
				const at = args.findIndex((a, k) => a === alias[1] && args[k - 1] !== "-c");
				if (at >= 0) recurse(alias[2]!.startsWith("!") ? alias[2]!.slice(1) : `git ${alias[2]} ${args.slice(at + 1).join(" ")}`);
			}
			const flag = argv[i]!;
			const value = argv[i + 1];
			if (value !== undefined && /^(-c|-e|--eval|--command|--execute)$/.test(flag)) {
				if (/^(python3?|node|ruby|perl|deno|bun|mongo|mongosh)$/.test(prog)) {
					hits.push(...executedCode(value));
					// 代码里再拉起 shell（os.system / execSync）时，字符串本身就是命令
					for (const m of value.matchAll(/(?:system|execSync|exec|popen|run|check_output|check_call)\s*\(\s*(["'`])([\s\S]*?)\1/g)) recurse(m[2]!);
				} else if (/\s/.test(value)) recurse(value);
			}
		}
	}
	return hits;
}
