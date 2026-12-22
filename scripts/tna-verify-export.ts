/** 校验一份整租户导出：`node scripts/tna-verify-export.ts <文件.ndjson>`。离线运行，不需要数据库也不连服务。 */
import { createReadStream } from "node:fs";
import { splitLines, verifyExport } from "../src/tna/enterprise/export.ts";

const file = process.argv[2];
if (!file) {
	console.error("用法：node scripts/tna-verify-export.ts <导出文件.ndjson>");
	process.exit(2);
}
try {
	const r = await verifyExport(splitLines(createReadStream(file, "utf8")));
	console.log(`租户 ${r.tenantId ?? "未知"}：${r.lines} 行，${r.tasks} 个任务，${r.events} 条事件，${r.audit} 条管理审计`);
	for (const p of r.problems) console.log(`  不一致：${p}`);
	console.log(r.ok ? "校验通过" : "校验不通过");
	process.exitCode = r.ok ? 0 : 1;
} catch (err) {
	console.error(`读不了这个文件：${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 2;
}
