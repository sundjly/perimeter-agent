/**
 * 只为推送而存在的 Service Worker：不拦请求、不做离线缓存。
 * 推送里缺省只有类别（见 docs/tna/http-api.md），所以文案在这里按语言拼。
 */
const TEXT = {
	zh: { decision: "有一项决策等你", review: "有一件结果等你审阅", exception: "有一项例外要你处理", notice: "有一条通知", test: "收得到，推送正常", foot: "点开就能处理" },
	en: { decision: "A decision is waiting for you", review: "A result is ready for your review", exception: "Something needs your attention", notice: "You have a notification", test: "It works. Notifications are on.", foot: "Tap to handle it" },
};
const CATEGORIES = ["decision", "review", "exception", "notice"];

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
	let data = {};
	try {
		data = e.data.json();
	} catch {
		// 内容坏了也得弹一条：浏览器不允许静默推送
	}
	const text = data.lang === "en" ? TEXT.en : TEXT.zh;
	const category = CATEGORIES.includes(data.category) ? data.category : undefined;
	e.waitUntil(self.registration.showNotification(data.category === "test" ? text.test : text[category ?? "notice"], {
		body: typeof data.title === "string" ? data.title : text.foot, tag: `tna-${category ?? "other"}`, renotify: true, icon: "/tna/icon-192.png", badge: "/tna/icon-192.png",
		lang: data.lang === "en" ? "en" : "zh-CN", data: { category },
	}));
});

self.addEventListener("notificationclick", (e) => {
	e.notification.close();
	const { category } = e.notification.data ?? {};
	e.waitUntil((async () => {
		const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
		// 本站还有别的页面（会话页），只认 TNA 自己的
		const open = windows.find((w) => ["/", "/tna", "/tna/", "/tna/index.html"].includes(new URL(w.url).pathname));
		if (!open) return self.clients.openWindow(`/tna/#/inbox${category ? `/${category}` : ""}`);
		await open.focus();
		open.postMessage({ type: "tna-open", category });
	})());
});
