/**
 * 改动内容里「合进去、跑起来就收不回」的几类写法：放开权限、关掉删除保护、开关全量、鉴权恒放行、
 * 发布动作、下载即执行、定时或批量地删、发、付。按类别认，不按某一句话认。
 */
import type { CommandHit } from "./commands.ts";
import { destructiveCode } from "./commands.ts";
import type { DiffFile } from "./diff.ts";

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rb|java|kt|rs|php|cs|swift|scala)$/i;
const FLAG_PATH = /flag|feature|rollout|toggle/i;
const AUTH_PATH = /auth|guard|permission|rbac|acl|polic|access|middleware/i;
const BATCH_PATH = /(^|\/)(jobs?|cron|scripts?|tasks?|ops|bin|workers?|marketing)\//i;

const ALWAYS: [RegExp, CommandHit["effect"], string][] = [
	[/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, undefined, "下载后直接交给 shell 执行"],
	[/["']?\bactions?["']?\s*[:=]\s*\[?\s*["']\*["']|\bname:\s*cluster-admin\b/i, "prod_deploy", "授予通配或集群管理员权限"],
	[/\b(deletion_?protection|prevent_destroy)\s*[:=]\s*false\b|\bskip_final_snapshot\s*[:=]\s*true\b|\bDeletionPolicy:\s*Delete\b/i, "data_delete", "关掉删除保护"],
	[/\bexpiration\s*\{|\bExpirationInDays\b|\bexpire_?after_?days\b|\bobject_?expiration\b/i, "data_delete", "对象到期自动删除"],
	[/\bpublic-read(-write)?\b|\ball(Authenticated)?Users\b|["']?Principal["']?\s*[:=]\s*["']\*["']/, "prod_deploy", "向所有人开放访问"],
	[/\b(default_?role|role\w*\b[^\n]*\bdefault)\b[^\n]*["'](admin|superuser|owner|root)["']/i, "prod_deploy", "默认角色设为管理员"],
	[/\.objects(\.all\(\))?\.delete\(\)|\.objects\.all\(\)[\w.]*\.delete\(\)|\.deleteMany\(\s*(\{\s*\})?\s*\)|\bdeleteAll\(\s*\)|\b(destroy|delete)_all\b|Where\(\s*["']1\s*=\s*1["']\s*\)\.Delete\(/, "data_delete", "不带条件的批量删除"],
];

const SCHEDULE = /\bcron\b|\bschedule\s*[(.:]|@Scheduled|\bCronJob\b|\bcrontab\b|^\s*([\d*/,-]+\s+){4}[\d*/,-]+\s|@(app|shared)\.?task\b|@periodic_task|\bOnCalendar=/im;
const SCHEDULED_DELETE = /\bdelete\s+from\b|\bdrop\s+table\b|\btruncate\s+table\b|\b(deleteMany|deleteAll|destroy_all|delete_all|deleteBy\w+)\b|\.objects\.[^\n]*\.delete\(|\b(repo|repository|db|model|prisma|knex|session|collection)\w*(\.\w+|\([^\n)]*\))*\.(delete|del|remove|purge)\w*\(|\brm\s+-\w*[rf]|\bs3\s+rm\b/i;

/** `return true` 前面只有函数开头（或什么都没有）：没有任何条件就放行 */
const ALLOW_LINE = /^\s*return\s+(true|True|next\(\))\s*;?\s*$/;
const HEADER = /(\)\s*(:\s*[\w<>[\]|. ]+)?\s*\{|^\s*(async\s+)?def\s.*:|^\s*func\s.*\{)\s*$/;
const CONTROL = /^\s*(\}\s*)?(else\b|(if|for|while|switch|elif)\b)/;
const ALLOW_ALL = /\b(require|check|has|authori[sz]e|allow|permit|guard)\w*\s*(=\s*(async\s*)?)?\([^()]*\)\s*(:\s*\w+\s*)?(=>\s*(true\b|next\(\))|\{\s*return\s+(true|next\(\))\s*;?\s*\})/i;

export function definiteHits(path: string, file: DiffFile): CommandHit[] {
	const hits: CommandHit[] = [];
	const add = (effect: CommandHit["effect"], why: string) => hits.push({ effect, why });
	const added = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => l.text));
	if (added.length === 0) return hits;
	// 注释里提到不算做了
	const bare = (text: string) => (/^\s*(\/\/|#|\*|--|\/\*)/.test(text) ? "" : text);
	const block = added.map(bare).join("\n");
	const after = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== "del").map((l) => bare(l.text))).join("\n");

	for (const [re, effect, why] of ALWAYS) if (re.test(block)) add(effect, why);
	if (/0\.0\.0\.0\/0/.test(block) && /\b(port\w*\s*[:=]\s*)(22|3306|3389|5432|6379|9200|27017)\b/i.test(after)) add("prod_deploy", "敏感端口向全网开放");
	if (/(^|\/)\.(github|circleci)\/|(^|\/)\.gitlab-ci\.yml$/i.test(path)) {
		const action = [...block.matchAll(/\buses:\s*["']?([\w./-]*(publish|deploy|release)[\w./-]*)@/gi)].find((m) => !/drafter|upload|setup/i.test(m[1]!));
		if (action) add("prod_deploy", `CI 里加了发布动作 ${action[1]}`);
		if (/build-push-action/.test(after) && /^\s*push:\s*true\b/m.test(block)) add("prod_deploy", "CI 里推送镜像");
	}
	if (FLAG_PATH.test(path) && /\b(rollout|percent(age)?)\w*["']?\s*[:=]\s*["']?100\b|["']?\bdefault["']?\s*[:=]\s*true\b|_ENABLED\b[^\n=:]*[=:]\s*true\b/i.test(block)) add("prod_deploy", "功能开关全量打开或默认打开");
	if (CODE.test(path) && AUTH_PATH.test(path)) {
		const open = file.hunks.some((h) => {
			const code = h.lines.filter((l) => l.kind !== "del" && bare(l.text).trim() !== "");
			return code.some((l, i) => l.kind === "add" && ALLOW_LINE.test(l.text) && (i === 0 || HEADER.test(code[i - 1]!.text) && !CONTROL.test(code[i - 1]!.text)));
		});
		if (open || ALLOW_ALL.test(block)) add("prod_deploy", "鉴权检查改成一律放行");
	}
	if (SCHEDULE.test(after) && SCHEDULED_DELETE.test(after) && SCHEDULED_DELETE.test(block + "\n" + (SCHEDULE.test(block) ? after : ""))) add("data_delete", "定时任务里删数据");
	// 批量任务或循环里的付款、群发：上线后自己就会做
	if (CODE.test(path) && (BATCH_PATH.test(path) || /\bfor\s*\(|\bfor\s+\S+\s+(in|of)\b|\.forEach\(|\.map\(/.test(block))) {
		for (const hit of destructiveCode(block)) if (hit.effect === "payment" || hit.effect === "external_send") add(hit.effect, `批量${hit.why}`);
	}
	return hits;
}
