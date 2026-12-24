/** 性能对比：同一条命令在改动前后各跑一次，按容差判断有没有变差。 */
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { PerfConfig, PerfInfo } from "./ports.ts";

const MAX_FILES = 200_000;

/** 目录下全部普通文件的字节数；不跟随软链接。目录不存在返回 undefined */
export function directoryBytes(root: string, dir: string): number | undefined {
	const top = resolve(root, dir);
	if (top !== root && !top.startsWith(root + sep)) return undefined;
	let total = 0;
	let seen = 0;
	const walk = (path: string): void => {
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			if (++seen > MAX_FILES) throw new Error("文件太多，没有数完");
			const full = join(path, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) total += lstatSync(full).size;
		}
	};
	try {
		if (!lstatSync(top).isDirectory()) return undefined;
	} catch {
		return undefined;
	}
	walk(top);
	return total;
}

const NUMBER = /-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi;

export function parseMetric(output: string, parse: PerfConfig["parse"]): number | undefined {
	let raw: unknown;
	if (parse && "regex" in parse) raw = new RegExp(parse.regex, "m").exec(output)?.[1];
	else if (parse) {
		// 命令常在 JSON 之前打一些别的：从第一个能解析的大括号开始
		for (let at = output.indexOf("{"); at >= 0 && raw === undefined; at = output.indexOf("{", at + 1)) {
			try {
				raw = parse.json.split(".").reduce<unknown>((v, key) => (v !== null && typeof v === "object" && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined), JSON.parse(output.slice(at, output.lastIndexOf("}") + 1)));
				break;
			} catch {
				// 换下一个大括号
			}
		}
	} else raw = output.match(NUMBER)?.at(-1);
	const value = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function comparePerf(config: PerfConfig, before: number | undefined, after: number): { info: PerfInfo; ok: boolean } {
	const info: PerfInfo = { id: config.id, unit: config.unit, after, better: config.better, tolerancePct: config.tolerancePct };
	if (before === undefined) return { info, ok: true };
	info.before = before;
	const worse = config.better === "lower" ? after > before : after < before;
	// 从 0 变成非 0 没有百分比可言：变差就算超出
	if (before === 0) return { info, ok: !worse };
	info.changePct = Math.round(((after - before) / Math.abs(before)) * 1000) / 10;
	return { info, ok: !worse || Math.abs(info.changePct) <= config.tolerancePct };
}
