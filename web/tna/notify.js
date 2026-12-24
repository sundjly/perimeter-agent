/** 系统提醒：页面在后台时，收件箱里新出现的事弹一条通知。浏览器和桌面壳走同一套。 */
import { categoryLabel, inboxRoute } from "./model.js";
import { tr, ts } from "./i18n.js";
import { tellHost } from "./native.js";

/** 一次冒出很多条时合成一条，别刷屏 */
const MERGE_OVER = 3;

/** 比上次多出来的条目；第一次读到的都是旧事，不提醒 */
export function createFresh() {
	let seen;
	return (items) => {
		const before = seen;
		seen = new Set(items.map((i) => i.id));
		return before ? items.filter((i) => i.category !== "notice" && !before.has(i.id)) : [];
	};
}

export function describeNotice(items) {
	if (items.length > MERGE_OVER) return [{ title: tr`${items.length} 件事等你处理`, body: items.map((i) => i.title).slice(0, MERGE_OVER).join(tr`、`), tag: "tna-many", route: { view: "inbox" } }];
	return items.map((i) => ({ title: `${categoryLabel(i.category)} · ${i.title}`, body: ts(i.ask), tag: i.id, route: inboxRoute(i) }));
}

export function createReminders({ enabled, go }) {
	const Api = window.Notification;
	const fresh = createFresh();
	return {
		/** granted / default / denied；不支持时是 undefined */
		state: () => Api?.permission,
		request: async () => Api.permission === "granted" || (await Api.requestPermission()) === "granted",
		update(items) {
			const found = fresh(items);
			if (!found.length || !enabled() || Api?.permission !== "granted" || (document.visibilityState === "visible" && document.hasFocus())) return;
			for (const { title, body, tag, route } of describeNotice(found)) {
				try {
					const notice = new Api(title, { body, tag });
					notice.addEventListener("click", () => {
						window.focus();
						tellHost({ type: "show" });
						go(route);
						notice.close();
					});
				} catch {
					// 有的手机浏览器只许 Service Worker 弹通知；弹不出来不影响收件箱
				}
			}
		},
	};
}
