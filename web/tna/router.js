/** hash 路由。服务端给的 id 只经 encodeURIComponent 进出地址栏。 */

const VIEWS = ["inbox", "task", "contract", "review", "context", "memory", "cockpit", "trace", "observe", "batch"];
/** 不是页面，是一个动作：桌面壳的菜单和外部链接用它直接打开某个入口 */
export const COMMANDS = ["new", "search", "settings"];
const INBOX_ONLY = ["decision", "review", "exception", "notice"];
const NEEDS_ID = new Set(["task", "contract", "review", "context", "trace", "batch"]);

function decode(s) {
	try {
		return decodeURIComponent(s);
	} catch {
		return "";
	}
}

export function parseCommand(hash) {
	const name = String(hash).replace(/^#\/?/, "");
	return COMMANDS.includes(name) ? name : undefined;
}

export function parseHash(hash) {
	const [view = "", id = "", extra = ""] = String(hash).replace(/^#\/?/, "").split("/").map(decode);
	if (!VIEWS.includes(view) || (NEEDS_ID.has(view) && !id)) return { view: "inbox" };
	const route = { view };
	if (NEEDS_ID.has(view)) route.id = id;
	if (view === "context" && extra) route.task = extra;
	// 通知点开直接到那一类
	if (view === "inbox" && INBOX_ONLY.includes(id)) route.id = id;
	return route;
}

export function formatHash(route) {
	return `#/${[route.view, route.id, route.task].filter(Boolean).map(encodeURIComponent).join("/")}`;
}
