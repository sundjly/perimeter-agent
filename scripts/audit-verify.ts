import { AuditLog } from "../src/audit/log.ts";

/**
 * 审计链校验 CLI（s6-runbook §1 的【人工】核对入口）。
 *
 *   node scripts/audit-verify.ts --file <audit.jsonl> [--expected-head <sha256>]
 *
 * --expected-head 是外部锚点（WORM/外部审计/上一轮存档）记录的链尾 hash。
 * 不传时只验「这份文件自身自洽」，验不出整链重写与尾部截断 —— 定期核对
 * 必须带锚点（见 AuditLog.verify 的注释）。
 *
 * 退出码：0＝通过；1＝校验失败（篡改/截尾/损坏行/文件缺失）；2＝参数错误。
 * 输出只有链元数据（head/lastSeq/brokenAt/reason），不含任何审计条目内容。
 */
const args = process.argv.slice(2);
const KNOWN_FLAGS = new Set(["--file", "--expected-head"]);

function fail(msg: string): never {
	console.error(msg);
	process.exit(2);
}

const usage = "用法：node scripts/audit-verify.ts --file <audit.jsonl> [--expected-head <sha256>]";

/** 严格消费 argv：未知 flag、重复 flag、缺值、游离位置参数一律退出 2 —— 静默忽略会让
 * 包装脚本核验错误的对象（如 --file A --file B 只验 A），宁可拒绝也不猜。 */
const values = new Map<string, string>();
const seen = new Set<string>();
for (let i = 0; i < args.length; i++) {
	const a = args[i]!;
	if (!a.startsWith("--")) fail(`游离参数：${a}\n${usage}`);
	if (!KNOWN_FLAGS.has(a)) fail(`未知参数：${a}\n${usage}`);
	if (seen.has(a)) fail(`重复参数：${a}\n${usage}`);
	seen.add(a);
	const v = args[i + 1];
	if (v === undefined || v.startsWith("--")) fail(`${a} 缺少值\n${usage}`);
	values.set(a, v);
	i += 1;
}

const file = values.get("--file");
if (!file) fail(usage);

const expectedHead = values.get("--expected-head");
if (expectedHead !== undefined && !/^[0-9a-f]{64}$/.test(expectedHead)) {
	fail("--expected-head 必须是 64 位十六进制 sha256");
}

const result = await AuditLog.verify(file, expectedHead);
console.log(JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
