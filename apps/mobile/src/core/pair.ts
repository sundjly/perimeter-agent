/** 配对：扫码或手输得到地址和一次性的码，换来只属于这台手机的凭证。 */
import { preferred, shown, tidy, type Target } from "../../../desktop/src/links.js";
import { tr, ts } from "../../../../web/tna/i18n.js";
import { allowed, type Fetch, within } from "./address.ts";
import type { Server } from "./types.ts";

const TIMEOUT_MS = 8_000;

export async function pair(target: Target, me: { name: string; platform: "ios" | "android" }, fetch: Fetch): Promise<{ server: Server; credential: string }> {
	if (!target.code) throw new Error(tr`还差配对码：在电脑上打开「设置 → 手机与设备」就能看到。`);
	const urls = preferred(target.urls.filter(allowed));
	// 码只能用一次：先找到通的地址再用
	const up = await Promise.all(urls.map((url) => within(TIMEOUT_MS, (signal) => fetch(`${url}/auth/config`, { signal })).then((r) => r.ok, () => false)));
	const url = urls[up.indexOf(true)];
	if (!url) throw new Error(tr`连不上这台电脑。它可能睡着了；没有开「在外面也要用」时，手机要和它在同一个 Wi-Fi 或 Tailscale 里。试过：${urls.map(shown).join(" · ")}`);
	const res = await within(TIMEOUT_MS, (signal) => fetch(`${url}/auth/device`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: target.code, ...me }), signal }));
	const body = await res.json().catch(() => undefined) as { device: { id: string }; credential?: string; server: { id: string; name: string; urls: string[] }; error?: { message?: string } } | undefined;
	if (!res.ok || !body?.credential) throw new Error(ts(body?.error?.message) ?? tr`请求失败（${res.status}）`);
	return { credential: body.credential, server: { id: body.server.id, name: target.name ?? body.server.name, device: body.device.id, urls: tidy([url, ...urls, ...body.server.urls.filter(allowed)]) } };
}
