import { percentile } from "../trace/timeline.ts";

const SAMPLES = 512;

interface Entry { count: number; failed: number; ms: number[]; next: number }

/** 接口耗时与 5xx 计数。只在内存里，重启清零；只按路由模板记，不记具体路径 */
export class RequestStats {
	readonly #since: number;
	readonly #routes = new Map<string, Entry>();

	constructor(now: number) {
		this.#since = now;
	}

	record(route: string, ms: number, status: number): void {
		let e = this.#routes.get(route);
		if (!e) this.#routes.set(route, e = { count: 0, failed: 0, ms: [], next: 0 });
		e.count++;
		if (status >= 500) e.failed++;
		e.ms[e.next] = ms;
		e.next = (e.next + 1) % SAMPLES;
	}

	snapshot() {
		return {
			since: this.#since,
			routes: [...this.#routes].map(([route, { count, failed, ms }]) => {
				const sorted = [...ms].sort((a, b) => a - b);
				return { route, count, failed, p50: Math.round(percentile(sorted, 0.5) ?? 0), p95: Math.round(percentile(sorted, 0.95) ?? 0) };
			}).sort((a, b) => b.count - a.count),
		};
	}
}
