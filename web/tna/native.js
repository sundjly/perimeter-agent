/**
 * 页面装在桌面应用或手机应用里时，宿主会在页面里放一个 `tnaHost`：{ kind, platform, tell }。
 * 页面只往外说发生了什么，由宿主决定怎么做；浏览器里没有它，一切照旧。
 */
const host = globalThis.tnaHost;
export const hostKind = ["desktop", "phone"].includes(host?.kind) ? host.kind : undefined;

export function tellHost(message) {
	try {
		host?.tell(JSON.stringify(message));
	} catch (err) {
		console.warn(err);
	}
}

/** 样式据此让出窗口按钮的位置 */
export function markHost(root) {
	if (!hostKind) return;
	root.dataset.host = hostKind;
	root.dataset.platform = String(host.platform ?? "");
}
