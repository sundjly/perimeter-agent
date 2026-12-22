/** 用 fetch 读 SSE（EventSource 带不了请求头），带续传与退避。 */

export function createSseParser(onMessage) {
	let buffer = "";
	let id = "";
	let event = "message";
	let data = [];
	return (chunk) => {
		buffer += chunk;
		let at;
		while ((at = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, at).replace(/\r$/, "");
			buffer = buffer.slice(at + 1);
			if (line === "") {
				if (data.length > 0 || event !== "message") onMessage({ id, event, data: data.join("\n") });
				event = "message";
				data = [];
				continue;
			}
			const colon = line.indexOf(":");
			if (colon === 0) continue;
			const field = colon < 0 ? line : line.slice(0, colon);
			const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
			if (field === "id") id = value;
			else if (field === "event") event = value;
			else if (field === "data") data.push(value);
		}
	};
}

export const backoffDelay = (attempt, random = Math.random) => Math.round(Math.min(30_000, 500 * 2 ** attempt) * (0.5 + random() / 2));

/**
 * open(since, signal) 返回流式 Response。onReset 表示缺口过大需整体刷新。
 * onStatus: "live" | "retrying"。空闲超过 idleMs（服务端每 20 秒保活）视为断线。
 */
export function connectStream({ open, onEvent, onReset, onStatus, idleMs = 45_000, delay = backoffDelay }) {
	let cursor = 0;
	let attempt = 0;
	let stopped = false;
	let controller;
	let timer;
	let wake;
	const run = async () => {
		while (!stopped) {
			controller = new AbortController();
			let idle;
			const beat = () => {
				clearTimeout(idle);
				idle = setTimeout(() => controller.abort(), idleMs);
			};
			try {
				beat();
				const res = await open(cursor, controller.signal);
				onStatus("live");
				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				const feed = createSseParser((msg) => {
					const seq = Number(msg.id);
					if (msg.id !== "" && Number.isFinite(seq)) cursor = seq;
					if (msg.event === "reset") onReset();
					else if (msg.event === "task") {
						let payload;
						try {
							payload = JSON.parse(msg.data);
						} catch {
							return;
						}
						onEvent(payload);
					}
				});
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					attempt = 0;
					beat();
					feed(decoder.decode(value, { stream: true }));
				}
			} catch {
				// 断线和中止走同一条重连路径
			}
			clearTimeout(idle);
			if (stopped) return;
			onStatus("retrying");
			await new Promise((resolve) => {
				wake = resolve;
				timer = setTimeout(resolve, delay(attempt++));
			});
		}
	};
	void run();
	return {
		stop() {
			stopped = true;
			clearTimeout(timer);
			wake?.();
			controller?.abort();
		},
		/** 网络恢复或页面回到前台时立即重试 */
		kick() {
			clearTimeout(timer);
			wake?.();
		},
	};
}
