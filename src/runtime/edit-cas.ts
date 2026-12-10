/**
 * 编辑 CAS（乐观并发）：Agent 的 edit/write 必须基于它最近一次 `read` 看到的版本，否则拒绝。
 *
 * - 基线（baseline）= 会话内、按绝对路径记录的整文件 sha256（"absent" = 文件不存在）。只放内存：
 *   重启后首次 edit 因无基线被拒，重读即可（fail-closed，记录只是缓存，不是事实来源）。
 * - 预检（preflight，perimeter-extension 的 beforeTool）：基线 ≠ 当前哈希 → 拒；无基线且文件已存在 → 拒；
 *   同一文件连续 CAS 失败 ESCALATE_AFTER 次 → 升级给人（走审批卡）。
 * - 原子校验（casEnv 包装的 writeFile）：写临时文件 → 同一次 exec 内「比较哈希 + 覆盖」，
 *   把检查与写入之间的窗口缩到一个 shell 进程内。仅用 ExecutionEnv 既有原语（writeFile/exec），不改 daemon。
 *   边界（如实）：不是内核级 CAS——人在比较与 cat 之间的微秒级写入仍可能被覆盖；真正原子需 daemon 支持。
 * - 拒绝时只返回「请重读」，不回传文件内容：内容回传会绕过 deny_reads。
 */
import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord";
import { FileError, err, type ExecutionEnv } from "@earendil-works/pi-durable/env";

export const ABSENT = "absent";
export const ESCALATE_AFTER = 3;
export const CAS_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** 比较成功才覆盖；不一致 exit 75。argv 传参，无字符串拼接注入面。 */
export const CAS_SCRIPT = String.raw`f="$1"; exp="$2"; tmp="$3"
h() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
if [ -e "$f" ]; then cur=$(h "$f"); else cur=absent; fi
if [ "$cur" != "$exp" ]; then rm -f "$tmp"; exit 75; fi
cat "$tmp" > "$f" && rm -f "$tmp"`;

export type CasCheck = { ok: true; baseHash: string } | { ok: false; reason: string; escalate: boolean; baseHash?: string };

export class EditCas {
	readonly #env: () => ExecutionEnv;
	readonly #baselines = new Map<string, string>();
	readonly #pendingReads = new Map<string, { path: string; hash: string }>();
	readonly #rejects = new Map<string, number>();
	readonly #armed = new Map<string, string>();
	readonly #written = new Map<string, string>();
	readonly #conflicts = new Set<string>();

	constructor(env: () => ExecutionEnv) { this.#env = env; }

	#ctx(signal?: AbortSignal): Context { return signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT; }

	/** 与工具同一解析（env.absolutePath）：基线键与 writeFile 收到的路径一致。 */
	async absolute(rawPath: string, signal?: AbortSignal): Promise<string> {
		const normalized = rawPath.replace(/[  -   　]/g, " ");
		const r = await this.#env().absolutePath(normalized.startsWith("@") ? normalized.slice(1) : normalized, this.#ctx(signal));
		if (!r.ok) throw r.error;
		return r.value;
	}

	/** 整文件 sha256；不存在 → "absent"；其余读失败抛出（调用方 fail-closed）。 */
	async hashFile(abs: string, signal?: AbortSignal): Promise<string> {
		const ctx = this.#ctx(signal);
		const r = await this.#env().readBinaryFile(abs, ctx);
		if (r.ok) return sha256(r.value);
		if (r.error.code === "not_found") return ABSENT;
		throw r.error;
	}

	// ---- read：读前取哈希（读期间文件被改 → 基线偏旧 → 之后 CAS 拒绝，方向安全），成功后落基线 ----
	async beginRead(callId: string, rawPath: string, signal?: AbortSignal): Promise<void> {
		const path = await this.absolute(rawPath, signal);
		this.#pendingReads.set(callId, { path, hash: await this.hashFile(path, signal) });
	}
	endRead(callId: string, ok: boolean): void {
		const p = this.#pendingReads.get(callId);
		this.#pendingReads.delete(callId);
		if (ok && p && p.hash !== ABSENT) this.#baselines.set(p.path, p.hash);
	}

	// ---- edit/write 预检 ----
	async preflight(rawPath: string, signal?: AbortSignal): Promise<CasCheck & { path: string }> {
		const path = await this.absolute(rawPath, signal);
		const current = await this.hashFile(path, signal);
		const base = this.#baselines.get(path);
		if (base === undefined) {
			if (current === ABSENT) return { ok: true, baseHash: ABSENT, path }; // 新建文件
			return this.#reject(path, "尚未 read 过该文件，拒绝直接修改；请先 read 后再 edit/write", undefined);
		}
		if (base !== current) return this.#reject(path, "文件在你上次 read 之后已被修改（他人或 bash），请重新 read 后基于最新内容再改", base);
		return { ok: true, baseHash: base, path };
	}
	#reject(path: string, reason: string, baseHash: string | undefined): CasCheck & { path: string } {
		const n = (this.#rejects.get(path) ?? 0) + 1;
		this.#rejects.set(path, n);
		return { ok: false, reason, escalate: n >= ESCALATE_AFTER, baseHash, path };
	}
	/** 通过预检后挂起期望哈希，由 casEnv.writeFile 消费（一次性）。 */
	arm(path: string, baseHash: string): void { this.#armed.set(path, baseHash); }
	disarm(path: string): void { this.#armed.delete(path); }
	/** 人工处理升级后：清计数与基线，Agent 必须重新 read。 */
	reset(path: string): void { this.#rejects.delete(path); this.#baselines.delete(path); }
	rejectCount(path: string): number { return this.#rejects.get(path) ?? 0; }

	/** edit/write 结束：成功 → 基线更新为自己写入的内容哈希并清计数；原子比较失败 → 计一次拒绝。返回是否原子冲突。 */
	endWrite(path: string, ok: boolean): { atomicConflict: boolean; count: number } {
		this.#armed.delete(path);
		const atomicConflict = this.#conflicts.delete(path);
		const written = this.#written.get(path);
		this.#written.delete(path);
		if (ok && written) { this.#baselines.set(path, written); this.#rejects.delete(path); }
		if (atomicConflict) this.#rejects.set(path, (this.#rejects.get(path) ?? 0) + 1);
		return { atomicConflict, count: this.#rejects.get(path) ?? 0 };
	}

	/** casEnv.writeFile 内部：取走一次性期望 */
	take(path: string): string | undefined { const v = this.#armed.get(path); this.#armed.delete(path); return v; }
	noteWritten(path: string, hash: string): void { this.#written.set(path, hash); }
	noteConflict(path: string): void { this.#conflicts.add(path); }
}

/** 包装工具用 env：仅拦截被 arm 的 writeFile，其余原样透传（方法绑定回目标对象，兼容私有字段）。 */
export function casEnv<T extends ExecutionEnv>(env: T, cas: EditCas): T {
	const casWrite = async (path: string, content: string | Uint8Array, expected: string, context: Context) => {
		const tmp = `${path}.cas-${randomUUID().slice(0, 8)}.tmp`;
		const w = await env.writeFile(tmp, content, context);
		if (!w.ok) return w;
		const r = await env.exec(["sh", "-c", CAS_SCRIPT, "sh", path, expected, tmp], { inheritEnv: false, env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" } }, context);
		if (r.ok && r.value.exitCode === 0) { cas.noteWritten(path, sha256(content)); return w; }
		await env.remove(tmp, { force: true }, context);
		if (r.ok && r.value.exitCode === 75) { cas.noteConflict(path); return err<void, FileError>(new FileError("invalid", "cas_conflict", path)); }
		return err<void, FileError>(new FileError("unknown", "cas_exec_failed", path));
	};
	return new Proxy(env, {
		get(target, prop) {
			if (prop === "writeFile") return (path: string, content: string | Uint8Array, context: Context) => {
				const expected = cas.take(path);
				return expected === undefined ? target.writeFile(path, content, context) : casWrite(path, content, expected, context);
			};
			const v = Reflect.get(target, prop, target);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}
