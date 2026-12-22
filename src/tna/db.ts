import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { acquireKernelLock, type KernelLock } from "../kernel-lock.ts";

/**
 * TNA 共享存储：单个 SQLite（WAL + synchronous=FULL），单进程独占（内核锁）。
 *
 * - 三个模块各自声明 migrations，互不读对方的表；跨模块只经服务接口。
 * - `tx` 是唯一的写入口：BEGIN IMMEDIATE，抛错即回滚；可嵌套（内层是外层事务里的
 *   SAVEPOINT），这样「追加事件 + 更新投影 + 写账本」天然原子。
 * - 时钟与 id 由外部注入，测试可完全确定。
 */
export interface Clock { now(): number }
export const systemClock: Clock = { now: () => Date.now() };

export type IdGen = (prefix: string) => string;
export const randomId: IdGen = (prefix) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 20)}`;

export interface Migration { id: string; sql: string }

export class TnaDb {
	readonly raw: DatabaseSync;
	readonly clock: Clock;
	readonly newId: IdGen;
	#lock: KernelLock | undefined;
	#depth = 0;
	#closed = false;
	#afterCommit: (() => void)[] = [];

	constructor(file: string, opts: { clock?: Clock; newId?: IdGen } = {}) {
		this.clock = opts.clock ?? systemClock;
		this.newId = opts.newId ?? randomId;
		if (file !== ":memory:") {
			mkdirSync(dirname(file), { recursive: true });
			this.#lock = acquireKernelLock(`${file}.lock.sqlite`, "TNA 状态库");
		}
		try {
			this.raw = new DatabaseSync(file);
			this.raw.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000;");
			this.raw.exec("CREATE TABLE IF NOT EXISTS tna_migrations (id TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT");
			this.migrate([{
				id: "core-blobs-1",
				sql: `CREATE TABLE tna_blobs (tenant_id TEXT NOT NULL, sha256 TEXT NOT NULL, media_type TEXT NOT NULL, bytes BLOB NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, sha256)) STRICT;`,
			}]);
		} catch (err) {
			this.#lock?.release();
			throw err;
		}
	}

	migrate(migrations: readonly Migration[]): void {
		this.tx(() => {
			for (const m of migrations) {
				if (this.get("SELECT 1 AS ok FROM tna_migrations WHERE id=?", m.id)) continue;
				this.raw.exec(m.sql);
				this.run("INSERT INTO tna_migrations (id, at) VALUES (?, ?)", m.id, this.clock.now());
			}
		});
	}

	/** fn 必须同步：事务内不允许 await（否则别的调用会混进同一个事务） */
	tx<T>(fn: () => T): T {
		if (this.#depth > 0) {
			// 内层用 SAVEPOINT：外层若捕获内层的错误继续走，内层的半截写入不会被一起提交
			const name = `sp${this.#depth}`;
			const pending = this.#afterCommit.length;
			this.raw.exec(`SAVEPOINT ${name}`);
			this.#depth++;
			try {
				const inner = fn();
				if (inner instanceof Promise) throw new Error("TnaDb.tx 的回调必须同步");
				this.raw.exec(`RELEASE ${name}`);
				return inner;
			} catch (err) {
				this.#afterCommit.length = pending;
				this.raw.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
				throw err;
			} finally {
				this.#depth--;
			}
		}
		this.raw.exec("BEGIN IMMEDIATE");
		this.#depth = 1;
		let result: T;
		try {
			result = fn();
			if (result instanceof Promise) throw new Error("TnaDb.tx 的回调必须同步");
			this.raw.exec("COMMIT");
		} catch (err) {
			this.#afterCommit = [];
			this.raw.exec("ROLLBACK");
			throw err;
		} finally {
			this.#depth = 0;
		}
		const callbacks = this.#afterCommit;
		this.#afterCommit = [];
		for (const cb of callbacks) cb();
		return result;
	}

	/** 提交成功后执行（通知订阅者用）；回滚则丢弃。事务外调用立即执行 */
	afterCommit(cb: () => void): void {
		if (this.#depth > 0) this.#afterCommit.push(cb);
		else cb();
	}

	get<R = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): R | undefined {
		return this.raw.prepare(sql).get(...params) as R | undefined;
	}
	all<R = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): R[] {
		return this.raw.prepare(sql).all(...params) as R[];
	}
	run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
		const r = this.raw.prepare(sql).run(...params);
		return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
	}

	putBlob(tenantId: string, bytes: Uint8Array | string, mediaType = "text/plain; charset=utf-8"): string {
		const buf = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
		const sha = createHash("sha256").update(buf).digest("hex");
		this.run("INSERT OR IGNORE INTO tna_blobs (tenant_id, sha256, media_type, bytes, at) VALUES (?,?,?,?,?)", tenantId, sha, mediaType, buf, this.clock.now());
		return sha;
	}
	getBlob(tenantId: string, sha256: string): { mediaType: string; bytes: Uint8Array } | undefined {
		const r = this.get<{ media_type: string; bytes: Uint8Array }>("SELECT media_type, bytes FROM tna_blobs WHERE tenant_id=? AND sha256=?", tenantId, sha256);
		return r && { mediaType: r.media_type, bytes: r.bytes };
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.raw.close();
		this.#lock?.release();
	}
}

/** 键序无关的稳定序列化：哈希链、输入哈希、幂等比对共用，避免各处各写一份 */
export function canonicalJson(value: unknown): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const o = value as Record<string, unknown>;
	return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}
export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
export const hashOf = (value: unknown): string => sha256(canonicalJson(value));

/** 固定类别的领域错误：API 层按 code 映射 HTTP 状态，不透传内部细节 */
export type TnaErrorCode =
	| "not_found" | "invalid_transition" | "invalid_input" | "forbidden"
	| "conflict" | "idempotency_mismatch" | "gate_rejected" | "unavailable";
export class TnaError extends Error {
	readonly code: TnaErrorCode;
	constructor(code: TnaErrorCode, message: string) {
		super(message);
		this.name = "TnaError";
		this.code = code;
	}
}
