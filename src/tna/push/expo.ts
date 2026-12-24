/**
 * 手机应用的推送：发给 Expo，由它转给苹果和谷歌。
 * 和浏览器推送不同，这条路的内容没有端到端加密，所以缺省只带类别、任务编号和待办数，不带标题。
 */
import type { Devices, DeviceTarget } from "../devices/store.ts";
import type { InboxItem } from "../types.ts";

const SEND = "https://exp.host/--/api/v2/push/send";
const RECEIPTS = "https://exp.host/--/api/v2/push/getReceipts";
const TIMEOUT_MS = 10_000;
/** 苹果和谷歌要过一会儿才知道送没送到，Expo 建议 15 分钟后来取 */
const RECEIPT_MS = 15 * 60_000;
const MAX_PENDING = 1_000;

export interface NativeItem { category: InboxItem["category"] | "test"; taskId?: string; title?: string; badge?: number }
interface Ticket { status?: string; id?: string; details?: { error?: string } }

const TEXT: Record<"zh" | "en", Record<NativeItem["category"], string>> = {
	zh: { decision: "有一项决策等你", review: "有一件结果等你审阅", exception: "有一项例外要你处理", notice: "有一条通知", test: "收得到，推送正常" },
	en: { decision: "A decision is waiting for you", review: "A result is ready for your review", exception: "Something needs your attention", notice: "You have a notification", test: "It works. Notifications are on." },
};

export class ExpoPush {
	readonly #devices: Devices;
	readonly #fetch: typeof fetch;
	readonly #log: (line: string) => void;
	/** 回执号 → 哪台设备 */
	#pending = new Map<string, { tenantId: string; token: string }>();
	#timer: NodeJS.Timeout | undefined;

	constructor(devices: Devices, fetcher: typeof fetch, log: (line: string) => void) {
		this.#devices = devices;
		this.#fetch = fetcher;
		this.#log = log;
	}

	async #post(url: string, body: unknown): Promise<unknown> {
		const res = await this.#fetch(url, {
			method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS), body: JSON.stringify(body),
			headers: { "content-type": "application/json", accept: "application/json" },
		});
		if (!res.ok) {
			await res.body?.cancel();
			throw new Error(`HTTP ${res.status}`);
		}
		return ((await res.json()) as { data?: unknown }).data;
	}

	/** 返回被接收的设备数 */
	async send(tenantId: string, targets: readonly DeviceTarget[], item: NativeItem): Promise<number> {
		const messages = targets.map(({ token, lang }) => {
			const text = TEXT[lang === "en" ? "en" : "zh"][item.category];
			return {
				to: token, title: item.title ? text : "TNA", body: item.title ?? text, sound: "default", channelId: item.category === "decision" ? "decision" : "default",
				priority: item.category === "decision" ? "high" : "default", ttl: 86_400, ...(item.badge === undefined ? {} : { badge: item.badge }),
				data: { category: item.category, ...(item.taskId ? { taskId: item.taskId } : {}), server: this.#devices.serverId },
			};
		});
		try {
			const tickets = await this.#post(SEND, messages) as Ticket[] | undefined;
			let sent = 0;
			targets.forEach(({ token }, i) => {
				const ticket = tickets?.[i];
				if (ticket?.status === "ok") {
					sent++;
					if (ticket.id && this.#pending.size < MAX_PENDING) this.#pending.set(ticket.id, { tenantId, token });
				} else this.#failed(tenantId, token, ticket?.details?.error);
			});
			this.#schedule();
			return sent;
		} catch (err) {
			this.#log(`[tna-push] exp.host 发送失败：${err instanceof Error ? err.name : typeof err}`);
			return 0;
		}
	}

	#failed(tenantId: string, token: string, error: string | undefined): void {
		// 应用被卸载或关了通知：不再往那里发
		if (error === "DeviceNotRegistered") this.#devices.clearPush(tenantId, token);
		else this.#log(`[tna-push] exp.host 没有接收：${error ?? "unknown"}`);
	}

	#schedule(): void {
		if (this.#timer || this.#pending.size === 0) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			void this.checkReceipts();
		}, RECEIPT_MS);
		this.#timer.unref();
	}

	async checkReceipts(): Promise<void> {
		const batch = [...this.#pending].slice(0, 300);
		for (const [id] of batch) this.#pending.delete(id);
		if (batch.length === 0) return;
		try {
			const receipts = await this.#post(RECEIPTS, { ids: batch.map(([id]) => id) }) as Record<string, Ticket> | undefined;
			for (const [id, { tenantId, token }] of batch) if (receipts?.[id]?.status === "error") this.#failed(tenantId, token, receipts[id].details?.error);
		} catch (err) {
			this.#log(`[tna-push] exp.host 回执没有取到：${err instanceof Error ? err.name : typeof err}`);
		}
		this.#schedule();
	}

	close(): void {
		clearTimeout(this.#timer);
	}
}
