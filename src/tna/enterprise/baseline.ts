/**
 * 基线校准（PRD §3.1–3.4）：从历史需求算出每个团队的注意力、周期与逃逸缺陷率。
 * 导入一次就是一个版本，原始记录留存；锁定后的版本才拿来算倍数，锁定人进审计。
 */
import { canonicalJson, type TnaDb, TnaError } from "../db.ts";
import { type Ctx, type RequirementSize, SIZE_POINTS } from "../types.ts";
import type { AdminAudit } from "./audit.ts";
import { parseCsv } from "./csv.ts";

/** 样本少于这个数就明示未达标（PRD §3.4） */
export const MIN_SAMPLES = 200;
const MAX_RECORDS = 5_000;
export const SIZES: readonly RequirementSize[] = ["S", "M", "L"];

export interface BaselineRecord {
	id: string;
	/** 毫秒时间戳 */
	proposedAt: number;
	releasedAt: number;
	size: RequirementSize;
	/** 角色 → 工时 */
	hours: Record<string, number>;
	escapedDefects: number;
}

export interface BaselineRow {
	/** null = 该团队全部规模合计 */
	size: RequirementSize | null;
	samples: number;
	points: number;
	hours: number;
	/** 每需求点注意力小时；没有点数时为 null */
	hoursPerPoint: number | null;
	/** 点 / 小时，与线上 VOAH 同单位 */
	voah: number | null;
	cycleMs: number | null;
	/** 有逃逸缺陷的需求占比，与线上同口径 */
	escapedRate: number | null;
}

export interface Baseline {
	project: string;
	version: number;
	importedBy: string;
	importedAt: number;
	note: string;
	samples: number;
	sufficient: boolean;
	rows: BaselineRow[];
	/** 各角色合计工时：看得出哪个角色没填 */
	roles: Record<string, number>;
	lockedBy?: string;
	lockedAt?: number;
}

const median = (values: number[]): number | null => {
	if (values.length === 0) return null;
	const s = [...values].sort((a, b) => a - b);
	return (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2;
};
const total = (hours: Record<string, number>): number => Object.values(hours).reduce((a, b) => a + b, 0);

export function summarizeBaseline(records: readonly BaselineRecord[], points: Record<RequirementSize, number> = SIZE_POINTS): BaselineRow[] {
	const row = (size: RequirementSize | null): BaselineRow => {
		const own = size === null ? [...records] : records.filter((r) => r.size === size);
		const sumPoints = own.reduce((n, r) => n + points[r.size], 0);
		const hours = own.reduce((n, r) => n + total(r.hours), 0);
		return {
			size, samples: own.length, points: sumPoints, hours,
			hoursPerPoint: sumPoints === 0 ? null : hours / sumPoints,
			voah: hours === 0 ? null : sumPoints / hours,
			cycleMs: median(own.map((r) => r.releasedAt - r.proposedAt)),
			escapedRate: own.length === 0 ? null : own.filter((r) => r.escapedDefects > 0).length / own.length,
		};
	};
	return [row(null), ...SIZES.map(row)];
}

/** 用历史工时校准点数（PRD §13.2）：以 S 档为 1，看另两档实际该是几点 */
export function calibratePoints(records: readonly BaselineRecord[]): { size: RequirementSize; samples: number; medianHours: number | null; points: number; suggested: number | null }[] {
	const rows = SIZES.map((size) => {
		const own = records.filter((r) => r.size === size);
		return { size, samples: own.length, medianHours: median(own.map((r) => total(r.hours))), points: SIZE_POINTS[size] };
	});
	const unit = rows[0]!.medianHours;
	return rows.map((r) => ({ ...r, suggested: !unit || r.medianHours === null ? null : Math.round((r.medianHours / unit) * 10) / 10 }));
}

// ───────────── 解析 ─────────────

function instant(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	// 只有日期的按 UTC 零点；带时刻的必须写时区，否则同一份文件在不同机器上算出不同的周期
	if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(text)) return undefined;
	const at = Date.parse(text);
	// Date.parse 会把 2025-02-30 顺延成 3 月
	return Number.isNaN(at) || (text.length === 10 && new Date(at).toISOString().slice(0, 10) !== text) ? undefined : at;
}
const amount = (value: unknown): number | undefined => {
	const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
};

type Raw = { id?: unknown; proposedAt?: unknown; releasedAt?: unknown; size?: unknown; hours?: unknown; escapedDefects?: unknown };

function fromCsv(text: string): Raw[] {
	const rows = parseCsv(text);
	if (!rows) throw new TnaError("invalid_input", "CSV 的引号没有闭合");
	const [head, ...body] = rows;
	const names = (head ?? []).map((c) => c.trim().toLowerCase());
	const need = ["id", "proposed_at", "released_at", "size", "escaped_defects"];
	const missing = need.filter((n) => !names.includes(n));
	const roles = names.flatMap((n, i) => (/^hours_./.test(n) ? [[n.slice(6), i] as const] : []));
	if (missing.length || roles.length === 0) throw new TnaError("invalid_input", `CSV 缺少列：${[...missing, ...(roles.length ? [] : ["hours_<角色>"])].join("、")}`);
	const at = (row: string[], name: string) => row[names.indexOf(name)]?.trim() ?? "";
	return body.map((row) => ({
		id: at(row, "id"), proposedAt: at(row, "proposed_at"), releasedAt: at(row, "released_at"), size: at(row, "size").toUpperCase(),
		escapedDefects: at(row, "escaped_defects"),
		hours: Object.fromEntries(roles.map(([role, i]) => [role, row[i]?.trim() || "0"])),
	}));
}

function fromJson(text: string): Raw[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new TnaError("invalid_input", "不是合法的 JSON");
	}
	if (!Array.isArray(data) || data.some((r) => r === null || typeof r !== "object")) throw new TnaError("invalid_input", "JSON 必须是需求对象的数组");
	return data as Raw[];
}

/** 任何一行有问题就整份拒绝并列出行号：悄悄丢掉坏行会让基线偏向好看的样本 */
export function parseBaseline(format: "csv" | "json", text: string): BaselineRecord[] {
	const raw = format === "csv" ? fromCsv(text) : fromJson(text);
	if (raw.length === 0) throw new TnaError("invalid_input", "没有任何需求记录");
	if (raw.length > MAX_RECORDS) throw new TnaError("invalid_input", `一次最多导入 ${MAX_RECORDS} 条`);
	const seen = new Set<string>();
	const problems: string[] = [];
	const records = raw.flatMap((r, i): BaselineRecord[] => {
		const why: string[] = [];
		const id = typeof r.id === "string" || typeof r.id === "number" ? String(r.id).trim() : "";
		if (!id || id.length > 200) why.push("id 为空或过长");
		else if (seen.has(id)) why.push("id 重复");
		seen.add(id);
		const proposedAt = instant(r.proposedAt);
		const releasedAt = instant(r.releasedAt);
		if (proposedAt === undefined || releasedAt === undefined) why.push("时间要写成 2025-01-31 或带时区的 ISO 8601");
		else if (releasedAt < proposedAt) why.push("上线早于提出");
		const size = SIZES.find((s) => s === r.size);
		if (!size) why.push("规模只能是 S / M / L");
		const hours: Record<string, number> = {};
		if (r.hours === null || typeof r.hours !== "object" || Array.isArray(r.hours)) why.push("缺少各角色工时");
		else for (const [role, value] of Object.entries(r.hours)) {
			const n = amount(value);
			if (n === undefined || !/^[^\p{Cc}]{1,40}$/u.test(role)) why.push("工时必须是非负数");
			else hours[role] = n;
		}
		const escapedDefects = amount(r.escapedDefects);
		if (escapedDefects === undefined || !Number.isInteger(escapedDefects)) why.push("逃逸缺陷数必须是非负整数");
		if (why.length === 0 && total(hours) === 0) why.push("工时合计为 0");
		if (why.length) {
			problems.push(`第 ${i + 1} 条记录：${[...new Set(why)].join("，")}`);
			return [];
		}
		return [{ id, proposedAt: proposedAt!, releasedAt: releasedAt!, size: size!, hours, escapedDefects: escapedDefects! }];
	});
	if (problems.length) throw new TnaError("invalid_input", `${problems.length} 条记录有问题，整份没有导入。${problems.slice(0, 5).join("；")}`);
	return records;
}

// ───────────── 存储 ─────────────

interface Row { project: string; version: number; imported_by: string; imported_at: number; note: string; records: string; locked_by: string | null; locked_at: number | null }

export class BaselineStore {
	readonly #db: TnaDb;
	readonly #audit: AdminAudit;

	constructor(db: TnaDb, audit: AdminAudit) {
		this.#db = db;
		this.#audit = audit;
		db.migrate([{
			id: "enterprise-baseline-1",
			sql: `
CREATE TABLE IF NOT EXISTS tna_baselines (tenant_id TEXT NOT NULL, project TEXT NOT NULL, version INTEGER NOT NULL, imported_by TEXT NOT NULL, imported_at INTEGER NOT NULL,
	note TEXT NOT NULL, records TEXT NOT NULL, locked_by TEXT, locked_at INTEGER, PRIMARY KEY (tenant_id, project, version)) STRICT;
CREATE TRIGGER IF NOT EXISTS tna_baselines_frozen BEFORE UPDATE ON tna_baselines
WHEN OLD.locked_at IS NOT NULL OR NEW.records != OLD.records OR NEW.version != OLD.version OR NEW.project != OLD.project
BEGIN SELECT RAISE(ABORT, '基线版本不可改'); END;
CREATE TRIGGER IF NOT EXISTS tna_baselines_no_delete BEFORE DELETE ON tna_baselines BEGIN SELECT RAISE(ABORT, '基线版本不可删'); END;`,
		}]);
	}

	#view(r: Row): Baseline {
		const records = JSON.parse(r.records) as BaselineRecord[];
		const roles: Record<string, number> = {};
		for (const rec of records) for (const [role, h] of Object.entries(rec.hours)) roles[role] = (roles[role] ?? 0) + h;
		return {
			project: r.project, version: r.version, importedBy: r.imported_by, importedAt: r.imported_at, note: r.note,
			samples: records.length, sufficient: records.length >= MIN_SAMPLES, rows: summarizeBaseline(records), roles,
			...(r.locked_by === null ? {} : { lockedBy: r.locked_by, lockedAt: r.locked_at! }),
		};
	}

	import(ctx: Ctx, project: string, records: BaselineRecord[], note = ""): Baseline {
		return this.#db.tx(() => {
			const version = this.#db.get<{ v: number | null }>("SELECT MAX(version) AS v FROM tna_baselines WHERE tenant_id=? AND project=?", ctx.tenantId, project)!.v ?? 0;
			this.#db.run("INSERT INTO tna_baselines (tenant_id, project, version, imported_by, imported_at, note, records) VALUES (?,?,?,?,?,?,?)",
				ctx.tenantId, project, version + 1, ctx.actor.id, this.#db.clock.now(), note, canonicalJson(records));
			this.#audit.record(ctx, "baseline.imported", project, { version: version + 1, samples: records.length });
			return this.get(ctx.tenantId, project, version + 1);
		});
	}

	lock(ctx: Ctx, project: string, version: number): Baseline {
		return this.#db.tx(() => {
			const found = this.get(ctx.tenantId, project, version);
			if (found.lockedAt !== undefined) throw new TnaError("conflict", "这个版本已经锁定");
			this.#db.run("UPDATE tna_baselines SET locked_by=?, locked_at=? WHERE tenant_id=? AND project=? AND version=?", ctx.actor.id, this.#db.clock.now(), ctx.tenantId, project, version);
			this.#audit.record(ctx, "baseline.locked", project, { version, samples: found.samples, sufficient: found.sufficient });
			return this.get(ctx.tenantId, project, version);
		});
	}

	get(tenantId: string, project: string, version: number): Baseline {
		const row = this.#db.get<Row>("SELECT * FROM tna_baselines WHERE tenant_id=? AND project=? AND version=?", tenantId, project, version);
		if (!row) throw new TnaError("not_found", "没有这个基线版本");
		return this.#view(row);
	}

	list(tenantId: string, project: string): Baseline[] {
		return this.#db.all<Row>("SELECT * FROM tna_baselines WHERE tenant_id=? AND project=? ORDER BY version DESC", tenantId, project).map((r) => this.#view(r));
	}

	/** 现行基线 = 最后锁定的那个版本；没锁定过就是未校准 */
	current(tenantId: string, project: string): Baseline | undefined {
		const row = this.#db.get<Row>("SELECT * FROM tna_baselines WHERE tenant_id=? AND project=? AND locked_at IS NOT NULL ORDER BY locked_at DESC, version DESC LIMIT 1", tenantId, project);
		return row && this.#view(row);
	}

	records(tenantId: string, project: string, version: number): BaselineRecord[] {
		const row = this.#db.get<{ records: string }>("SELECT records FROM tna_baselines WHERE tenant_id=? AND project=? AND version=?", tenantId, project, version);
		if (!row) throw new TnaError("not_found", "没有这个基线版本");
		return JSON.parse(row.records) as BaselineRecord[];
	}

	projects(tenantId: string): string[] {
		return this.#db.all<{ project: string }>("SELECT DISTINCT project FROM tna_baselines WHERE tenant_id=? ORDER BY project", tenantId).map((r) => r.project);
	}
}

