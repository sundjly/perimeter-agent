/** 手机与桌面应用：配对、移除、远程访问开关、原生推送登记（docs/tna/http-api.md §13） */
import { TnaError } from "../db.ts";
import { machineName } from "../devices/network.ts";
import { REMOTE_MODES, type RemoteAccess } from "../devices/remote.ts";
import type { Device, Devices } from "../devices/store.ts";
import type { TnaAppPort } from "./app-port.ts";
import { HttpError, notFound } from "./http.ts";
import { type ApiRequest, route, type Route } from "./router.ts";
import { obj, oneOf, opt, str } from "./schema.ts";

type Request = Pick<ApiRequest, "caller" | "ctx">;

/** 手机相机扫了直接开网页，应用里扫了直接配对：两边认的是同一条链接 */
export function pairingLink(urls: readonly string[], code: string, name: string): string {
	const params = new URLSearchParams([["c", code.replace("-", "")], ...urls.slice(1, 4).map((u) => ["u", u]), ["n", name]]);
	return `${urls[0]}/pair#${params}`;
}

export function deviceRoutes(app: TnaAppPort, devices: Devices, remote: RemoteAccess): Route[] {
	const own = (r: Request, id: string): Device => {
		const device = devices.get(r.ctx.tenantId, id);
		if (!device || (device.owner !== r.ctx.actor.id && !app.isAdmin(r.ctx))) throw notFound();
		return device;
	};
	/** 丢了的手机不能自己再放进来一台，也不能把这台电脑开放出去 */
	const notFromDevice = (r: Request): void => {
		if (r.caller.via === "device") throw new TnaError("forbidden", "请在电脑上做这件事");
	};
	const self = (r: Request): Device => r.caller.device ?? (() => { throw new HttpError(403, "forbidden", "只有配对过的设备能做这件事"); })();
	const requireAdmin = (r: Request): void => {
		if (!app.isAdmin(r.ctx)) throw new TnaError("forbidden", "只有管理员可以做这件事");
	};

	return [
		route("GET", "/devices", { query: { all: opt(oneOf(["1"])) } }, (r) => {
			if (r.query.all) requireAdmin(r);
			return { devices: devices.list(r.ctx.tenantId, r.query.all ? undefined : r.ctx.actor.id).map((d) => ({ ...d, current: d.id === r.caller.device?.id })) };
		}),
		route("POST", "/devices/pairings", {}, (r) => {
			notFromDevice(r);
			const { mode, routes, error } = remote.status();
			const urls = routes.map((x) => x.url);
			if (urls.length === 0) throw new TnaError("invalid_transition", error ? `手机访问没有开起来：${error}` : mode === "off" ? "先打开手机访问，再配对" : "这台电脑没有连着局域网或 Tailscale，手机连不过来；连上网络再配对");
			const { code, expiresAt } = devices.offer(r.ctx);
			const name = machineName();
			return { code, expiresAt, link: pairingLink(urls, code, name), urls, name };
		}),
		route("POST", "/devices/:id/revoke", {}, (r) => {
			devices.revoke(r.ctx, own(r, r.params.id!).id);
			return {};
		}),
		route("POST", "/devices/push", { body: obj({ token: str(120), lang: oneOf(["zh", "en"]) }) }, (r) => {
			devices.setPush(r.ctx.tenantId, self(r).id, r.body.token, r.body.lang);
			return {};
		}),
		route("DELETE", "/devices/push", {}, (r) => {
			devices.clearPushOf(r.ctx.tenantId, self(r).id);
			return {};
		}),
		route("POST", "/session/web", {}, (r) => ({ code: devices.webCode(self(r).id) })),

		route("GET", "/remote", {}, () => remote.status()),
		route("POST", "/remote", { body: obj({ mode: oneOf(REMOTE_MODES), url: opt(str(300, 0)) }) }, (r) => {
			notFromDevice(r);
			requireAdmin(r);
			return remote.set(r.body);
		}),
	];
}
