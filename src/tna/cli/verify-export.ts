/** `tna verify-export <文件.ndjson>`：离线校验一份整租户导出，不需要数据库也不连服务。返回退出码 */
import { createReadStream } from "node:fs";
import { splitLines, verifyExport } from "../enterprise/export.ts";

export async function verifyExportFile(file: string, say: (line: string) => void): Promise<number> {
	try {
		const r = await verifyExport(splitLines(createReadStream(file, "utf8")));
		say(`租户 ${r.tenantId ?? "?"}：${r.lines} 行，${r.tasks} 个任务，${r.events} 条事件，${r.audit} 条管理审计`);
		for (const p of r.problems) say(`不一致：${p}`);
		say(r.ok ? "校验通过" : "校验不通过");
		return r.ok ? 0 : 1;
	} catch (err) {
		say(`读不了这个文件：${err instanceof Error ? err.message : String(err)}`);
		return 2;
	}
}
