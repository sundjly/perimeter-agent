/** 当地时刻与时间戳的换算：定时触发、免打扰、摘要时间点共用 */

export function wallClock(at: number, timeZone: string): { y: number; m: number; d: number; asUtc: number } {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
	}).formatToParts(at);
	const n = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)!.value);
	return { y: n("year"), m: n("month"), d: n("day"), asUtc: Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) };
}

/** 当地某日某时刻对应的时间戳；夏令时跳过的时刻顺延一小时 */
export function zonedInstant(y: number, m: number, d: number, hour: number, minute: number, timeZone: string): number {
	const wanted = Date.UTC(y, m - 1, d, hour, minute);
	const offset = (at: number) => wallClock(at, timeZone).asUtc - at;
	const first = wanted - offset(wanted);
	return wanted - offset(first);
}

const instantOn = (now: number, dayOffset: number, clock: string, timeZone: string): number => {
	const [hour, minute] = clock.split(":").map(Number) as [number, number];
	const today = wallClock(now, timeZone);
	const day = new Date(Date.UTC(today.y, today.m - 1, today.d + dayOffset));
	return zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, timeZone);
};

/** 不晚于 now 的最近一个「每天 HH:MM」 */
export function latestDaily(clock: string, timeZone: string, now: number): number {
	for (let back = 0; ; back++) {
		const slot = instantOn(now, -back, clock, timeZone);
		if (slot <= now) return slot;
	}
}

/** 晚于 now 的下一个「每天 HH:MM」 */
export function nextDaily(clock: string, timeZone: string, now: number): number {
	for (let ahead = 0; ; ahead++) {
		const slot = instantOn(now, ahead, clock, timeZone);
		if (slot > now) return slot;
	}
}

export function isTimeZone(name: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: name });
		return true;
	} catch {
		return false;
	}
}
