/** 打断预算与免打扰（PRD R-12）：每个人自己定上限、安静时段和摘要时间，只会比管理员的更严。 */
import { TnaError, type TnaDb } from "../db.ts";
import type { InboxItem } from "../types.ts";
import { isTimeZone, latestDaily, nextDaily, wallClock } from "../zoned.ts";

const DAY = 86_400_000;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
export const MAX_DIGESTS = 6;

export interface FocusPrefs {
	/** 每天最多打断几次；不设则用管理员的上限 */
	dailyLimit?: number;
	/** 当地时刻，跨零点也可以（22:00 → 08:00） */
	quiet?: { from: string; to: string };
	/** 摘要时间点；设了之后，不急的事攒到这些时刻再一起出现 */
	digestAt: string[];
	timeZone: string;
}
const DEFAULTS: FocusPrefs = { digestAt: [], timeZone: "UTC" };

export function checkFocus(p: FocusPrefs, adminLimit: number): FocusPrefs {
	const bad = (why: string): never => { throw new TnaError("invalid_input", why); };
	if (p.dailyLimit !== undefined && !(Number.isInteger(p.dailyLimit) && p.dailyLimit >= 0 && p.dailyLimit <= adminLimit)) bad(`每日打断上限必须是 0 到 ${adminLimit} 之间的整数`);
	if (!isTimeZone(p.timeZone)) bad("不认识这个时区");
	if (p.quiet && (!CLOCK.test(p.quiet.from) || !CLOCK.test(p.quiet.to))) bad("时刻要写成 HH:MM");
	if (p.quiet && p.quiet.from === p.quiet.to) bad("免打扰的开始和结束不能相同");
	if (p.digestAt.length > MAX_DIGESTS || p.digestAt.some((t) => !CLOCK.test(t))) bad(`摘要时间最多 ${MAX_DIGESTS} 个，写成 HH:MM`);
	return { ...p, digestAt: [...new Set(p.digestAt)].sort() };
}

/** 这个人当地的第几天：打断额度按他自己的一天清零 */
export const localDay = (timeZone: string, now: number): number => Math.floor((timeZone === "UTC" ? now : wallClock(now, timeZone).asUtc) / DAY);

export interface FocusState {
	/** 正在免打扰，到这个时刻为止 */
	quietUntil?: number;
	/** 不急的事下一次集中出现的时刻 */
	nextDigestAt?: number;
	/** 这一条现在该不该放进摘要 */
	hold: (item: Pick<InboxItem, "digestible" | "blocking" | "since">) => boolean;
}

export function focusState(p: FocusPrefs, now: number): FocusState {
	const quietUntil = p.quiet && latestDaily(p.quiet.from, p.timeZone, now) >= latestDaily(p.quiet.to, p.timeZone, now) ? nextDaily(p.quiet.to, p.timeZone, now) : undefined;
	const released = p.digestAt.length ? Math.max(...p.digestAt.map((t) => latestDaily(t, p.timeZone, now))) : undefined;
	const nextDigestAt = p.digestAt.length ? Math.min(...p.digestAt.map((t) => nextDaily(t, p.timeZone, now))) : undefined;
	return {
		...(quietUntil === undefined ? {} : { quietUntil }), ...(nextDigestAt === undefined ? {} : { nextDigestAt }),
		// R3 与挡着别人的事照常打断
		hold: (item) => item.digestible && item.blocking === 0 && (quietUntil !== undefined || (released !== undefined && item.since > released)),
	};
}

export class FocusStore {
	readonly #db: TnaDb;

	constructor(db: TnaDb) {
		this.#db = db;
		db.migrate([{
			id: "review-focus-1",
			sql: "CREATE TABLE IF NOT EXISTS review_focus (tenant_id TEXT NOT NULL, actor TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tenant_id, actor)) STRICT;",
		}]);
	}

	get(tenantId: string, actor: string): FocusPrefs {
		const row = this.#db.get<{ data: string }>("SELECT data FROM review_focus WHERE tenant_id=? AND actor=?", tenantId, actor);
		return row ? { ...DEFAULTS, ...JSON.parse(row.data) as FocusPrefs } : { ...DEFAULTS };
	}

	set(tenantId: string, actor: string, prefs: FocusPrefs, adminLimit: number): FocusPrefs {
		const checked = checkFocus(prefs, adminLimit);
		this.#db.run("INSERT INTO review_focus (tenant_id, actor, data) VALUES (?,?,?) ON CONFLICT (tenant_id, actor) DO UPDATE SET data=excluded.data", tenantId, actor, JSON.stringify(checked));
		return checked;
	}

	/** 管理员后来调低上限时，以更低的为准 */
	limitOf(tenantId: string, actor: string, adminLimit: number): number {
		return Math.min(adminLimit, this.get(tenantId, actor).dailyLimit ?? adminLimit);
	}

	/** 收件箱之外的通知渠道发之前问一句；该攒着的返回 false */
	mayNotify(tenantId: string, actor: string, item: Pick<InboxItem, "digestible" | "blocking" | "since">, now: number): boolean {
		return !focusState(this.get(tenantId, actor), now).hold(item);
	}
}
