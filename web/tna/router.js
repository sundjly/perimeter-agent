/** hash 路由。服务端给的 id 只经 encodeURIComponent 进出地址栏。 */

const VIEWS = ["inbox", "task", "contract", "review", "context", "recall", "memory", "cockpit", "trace", "observe", "knowledge", "integrations", "batch", "metrics", "admin", "cli"];
/** 不是页面，是一个动作：桌面壳的菜单和外部链接用它直接打开某个入口 */
export const COMMANDS = ["new", "search", "settings"];
const INBOX_ONLY = ["decision", "review", "exception", "notice"];
const NEEDS_ID = new Set(["task", "contract", "review", "context", "recall", "trace", "batch", "cli"]);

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

/** `tna` 启动时打开的链接：#login=<令牌>&actor=<名字> */
export function parseLogin(hash) {
	const params = new URLSearchParams(String(hash).replace(/^#/, ""));
	const token = params.get("login");
	return token ? { token, actor: params.get("actor") ?? "" } : undefined;
}

export function parseHash(hash) {
	const [view = "", id = "", extra = ""] = String(hash).replace(/^#\/?/, "").split("/").map(decode);
	if (!VIEWS.includes(view) || (NEEDS_ID.has(view) && !id)) return { view: "inbox" };
	const route = { view };
	if (NEEDS_ID.has(view)) route.id = id;
	// 管理页分几块，每块有自己的地址
	if (view === "admin" && id) route.id = id;
	// 命令行登录：第一段是 challenge，第二段是它在本机监听的端口与 state
	if ((view === "context" || view === "cli") && extra) route.task = extra;
	// 通知点开直接到那一类
	if (view === "inbox" && INBOX_ONLY.includes(id)) route.id = id;
	// 第一段是页签，第二段是项目
	if (view === "knowledge") Object.assign(route, id && { id }, id && extra && { task: extra });
	return route;
}

export function formatHash(route) {
	return `#/${[route.view, route.id, route.task].filter(Boolean).map(encodeURIComponent).join("/")}`;
}
