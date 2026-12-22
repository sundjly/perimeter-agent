/**
 * 访问令牌（PRD T-11）：给外部系统和别的 agent 用。
 * 库里只有哈希；明文只在创建时出现一次。能调哪些接口按白名单逐条列出，没列的一律拒绝。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type TnaDb, TnaError } from "../db.ts";
import type { Ctx } from "../types.ts";
import type { AdminAudit } from "./audit.ts";

export const SCOPES = ["read", "delegate", "review"] as const;
export type Scope = typeof SCOPES[number];
export const MAX_TOKEN_DAYS = 365;
const MAX_ACTIVE = 50;
const DAY = 86_400_000;

export interface AccessToken {
	id: string;
	/** personal 由本人建；service 由管理员建给一套系统用，权限仍是建它的那个人的 */
	kind: "personal" | "service";
	name: string;
	owner: string;
	scopes: Scope[];
	/** 只能碰这些项目；空 = 本人看得见的全部 */
	projects: string[];
	createdAt: number;
	expiresAt: number;
	revokedAt?: number;
	revokedBy?: string;
	lastUsedAt?: number;
}

/** 令牌能调的接口与需要的作用域。确认契约、验收、授权、放行、交付、导出这些必须本人在界面上做，故意不列 */
export const TOKEN_ROUTES: Readonly<Record<string, Scope>> = {
	"GET /me": "read", "GET /projects": "read", "GET /openapi.json": "read",
	"GET /tasks": "read", "GET /tasks/:id": "read", "GET /tasks/:id/events": "read", "GET /tasks/:id/brief": "read", "GET /tasks/:id/trace": "read",
	"GET /tasks/:id/artifacts/:artifactId": "read", "GET /tasks/:id/evidence/:evidenceId": "read", "GET /tasks/:id/card": "read",
	"GET /inbox": "read", "GET /memories": "read", "GET /memories/:id/history": "read", "GET /manifests/:id": "read", "GET /cockpit": "read", "GET /metrics": "read", "GET /stream": "read",
	"POST /messages": "delegate", "POST /tasks/:id/comments": "delegate", "POST /memories/propose": "delegate",
	"POST /decisions/:taskId/:requestId/resolve": "review", "POST /tasks/:id/request-changes": "review",
};

interface Row {
	id: string; tenant_id: string; kind: AccessToken["kind"]; name: string; owner: string; scopes: string; projects: string; hash: string;
	created_at: number; expires_at: number; revoked_at: number | null; revoked_by: string | null; last_used_at: number | null;
}
const toToken = (r: Row): AccessToken => ({
	id: r.id, kind: r.kind, name: r.name, owner: r.owner, scopes: JSON.parse(r.scopes) as Scope[], projects: JSON.parse(r.projects) as string[],
	createdAt: r.created_at, expiresAt: r.expires_at,
	...(r.revoked_at === null ? {} : { revokedAt: r.revoked_at, revokedBy: r.revoked_by! }), ...(r.last_used_at === null ? {} : { lastUsedAt: r.last_used_at }),
});
const digest = (secret: string): Buffer => createHash("sha256").update(secret).digest();
const FORMAT = /^tna_(tok_[A-Za-z0-9_]{1,40})\.([A-Za-z0-9_-]{43})$/;
export const looksLikeToken = (credential: string): boolean => credential.startsWith("tna_tok_");

/** 事件日志里的署名：看得出是哪个工具、哪把令牌 */
export const agentIdOf = (t: AccessToken): string => `agent:${t.name}/${t.id}`;

export class AccessTokens {
	readonly #db: TnaDb;
	readonly #audit: AdminAudit;

	constructor(db: TnaDb, audit: AdminAudit) {
		this.#db = db;
		this.#audit = audit;
		db.migrate([{
			id: "enterprise-tokens-1",
			sql: `CREATE TABLE IF NOT EXISTS tna_access_tokens (tenant_id TEXT NOT NULL, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, name TEXT NOT NULL, owner TEXT NOT NULL, scopes TEXT NOT NULL, projects TEXT NOT NULL,
	hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT, last_used_at INTEGER, PRIMARY KEY (tenant_id, id)) STRICT;`,
		}]);
	}

	/** 返回的 secret 只有这一次机会看到 */
	create(ctx: Ctx, input: { kind: AccessToken["kind"]; name: string; scopes: Scope[]; projects?: string[]; days: number }): { token: AccessToken; secret: string } {
		const name = input.name.trim();
		if (!/^[^\p{Cc}\p{Cf}/]{1,60}$/u.test(name)) throw new TnaError("invalid_input", "令牌名称为空、过长或含有特殊字符");
		const scopes = SCOPES.filter((s) => input.scopes.includes(s));
		if (scopes.length === 0) throw new TnaError("invalid_input", "至少选一个作用域");
		if (!(Number.isInteger(input.days) && input.days >= 1 && input.days <= MAX_TOKEN_DAYS)) throw new TnaError("invalid_input", `有效期必须是 1 到 ${MAX_TOKEN_DAYS} 天`);
		return this.#db.tx(() => {
			const now = this.#db.clock.now();
			const active = this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tna_access_tokens WHERE tenant_id=? AND owner=? AND revoked_at IS NULL AND expires_at>?", ctx.tenantId, ctx.actor.id, now)!.n;
			if (active >= MAX_ACTIVE) throw new TnaError("conflict", "有效的令牌太多，请先撤销不用的");
			const id = this.#db.newId("tok");
			const secret = `tna_${id}.${randomBytes(32).toString("base64url")}`;
			this.#db.run("INSERT INTO tna_access_tokens (tenant_id, id, kind, name, owner, scopes, projects, hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
				ctx.tenantId, id, input.kind, name, ctx.actor.id, JSON.stringify(scopes), JSON.stringify(input.projects ?? []), digest(secret).toString("hex"), now, now + input.days * DAY);
			const token = this.get(ctx.tenantId, id)!;
			this.#audit.record(ctx, "token.created", id, { kind: input.kind, name, scopes, projects: token.projects, expiresAt: token.expiresAt });
			return { token, secret };
		});
	}

	get(tenantId: string, id: string): AccessToken | undefined {
		const row = this.#db.get<Row>("SELECT * FROM tna_access_tokens WHERE tenant_id=? AND id=?", tenantId, id);
		return row && toToken(row);
	}

	list(tenantId: string, owner?: string): AccessToken[] {
		return this.#db.all<Row>("SELECT * FROM tna_access_tokens WHERE tenant_id=? AND (? IS NULL OR owner=?) ORDER BY created_at DESC, id", tenantId, owner ?? null, owner ?? null).map(toToken);
	}

	revoke(ctx: Ctx, id: string): AccessToken {
		return this.#db.tx(() => {
			const { changes } = this.#db.run("UPDATE tna_access_tokens SET revoked_at=?, revoked_by=? WHERE tenant_id=? AND id=? AND revoked_at IS NULL", this.#db.clock.now(), ctx.actor.id, ctx.tenantId, id);
			if (changes === 0) throw new TnaError("conflict", "令牌已经撤销过");
			this.#audit.record(ctx, "token.revoked", id);
			return this.get(ctx.tenantId, id)!;
		});
	}

	/** 验不过一律返回 undefined，不说是哪一条没过 */
	verify(credential: string): { tenantId: string; token: AccessToken } | undefined {
		const id = FORMAT.exec(credential)?.[1];
		if (!id) return undefined;
		const row = this.#db.get<Row>("SELECT * FROM tna_access_tokens WHERE id=?", id);
		const same = timingSafeEqual(digest(credential), row ? Buffer.from(row.hash, "hex") : Buffer.alloc(32));
		const now = this.#db.clock.now();
		if (!row || !same || row.revoked_at !== null || row.expires_at <= now) return undefined;
		// 一分钟记一次就够看，别让每个读请求都落一次盘
		if ((row.last_used_at ?? 0) < now - 60_000) this.#db.run("UPDATE tna_access_tokens SET last_used_at=? WHERE tenant_id=? AND id=?", now, row.tenant_id, id);
		return { tenantId: row.tenant_id, token: toToken(row) };
	}

	usable(tenantId: string, id: string): boolean {
		const t = this.get(tenantId, id);
		return t !== undefined && t.revokedAt === undefined && t.expiresAt > this.#db.clock.now();
	}
}
