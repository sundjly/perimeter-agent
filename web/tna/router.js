/** hash 路由。服务端给的 id 只经 encodeURIComponent 进出地址栏。 */

const VIEWS = ["inbox", "task", "contract", "review", "context", "memory", "cockpit", "trace", "observe"];
const NEEDS_ID = new Set(["task", "contract", "review", "context", "trace"]);

function decode(s) {
	try {
		return decodeURIComponent(s);
	} catch {
		return "";
	}
}

export function parseHash(hash) {
	const [view = "", id = "", extra = ""] = String(hash).replace(/^#\/?/, "").split("/").map(decode);
	if (!VIEWS.includes(view) || (NEEDS_ID.has(view) && !id)) return { view: "inbox" };
	const route = { view };
	if (NEEDS_ID.has(view)) route.id = id;
	if (view === "context" && extra) route.task = extra;
	return route;
}

export function formatHash(route) {
	return `#/${[route.view, route.id, route.task].filter(Boolean).map(encodeURIComponent).join("/")}`;
}
