/** 本机在局域网和 Tailscale 上的地址，以及「对方是不是自己网络里的」。 */
import { hostname, networkInterfaces } from "node:os";

export type RouteKind = "lan" | "tailscale" | "url" | "relay";
export interface Route { url: string; kind: RouteKind }

const v4 = (ip: string): number[] | undefined => {
	const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)?.slice(1).map(Number);
	return parts?.every((n) => n <= 255) ? parts : undefined;
};
const unmap = (ip: string): string => ip.replace(/^::ffff:(?=\d+\.)/i, "");

/** Tailscale 用的运营商级 NAT 网段 */
export const isTailnet = (ip: string): boolean => {
	const [a, b] = v4(unmap(ip)) ?? [];
	return (a === 100 && b! >= 64 && b! <= 127) || /^fd7a:115c:a1e0:/i.test(ip);
};

/** 内网、链路本地、Tailscale、回环。公网来的一律不接：这条通道是给自己的设备用的 */
export function isPrivate(address: string): boolean {
	const ip = unmap(address);
	const parts = v4(ip);
	if (parts) {
		const [a, b] = parts as [number, number];
		return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || isTailnet(ip);
	}
	return ip === "::1" || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip);
}

/** 容器与虚拟机的网桥：手机连不上，列出来只会让人扫了没反应 */
const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vboxnet|podman|cni|flannel|cali|lxc|vEthernet|bridge\d)/i;

export function localRoutes(port: number, interfaces = networkInterfaces()): Route[] {
	const found: Route[] = [];
	for (const [name, list] of Object.entries(interfaces)) {
		if (VIRTUAL.test(name)) continue;
		for (const a of list ?? []) {
			if (a.internal || a.family !== "IPv4" || !isPrivate(a.address) || a.address.startsWith("169.254.")) continue;
			found.push({ url: `http://${a.address}:${port}`, kind: isTailnet(a.address) ? "tailscale" : "lan" });
		}
	}
	return found.sort((a, b) => a.kind.localeCompare(b.kind));
}

export const machineName = (): string => hostname().replace(/\.(local|lan|home)$/i, "").slice(0, 60) || "TNA";

/** 远程通道的 Host：IP、单段主机名、.local、Tailscale 域名，或配置里写明的地址 */
export function remoteHostOk(host: string | undefined, extra: ReadonlySet<string>): boolean {
	if (!host || host.length > 255) return false;
	const lower = host.toLowerCase();
	if (extra.has(lower)) return true;
	const name = lower.replace(/:\d{1,5}$/, "");
	if (/^\[[0-9a-f:]+\]$/.test(name)) return isPrivate(name.slice(1, -1));
	if (v4(name)) return isPrivate(name);
	return /^[a-z0-9-]+(\.local|(\.[a-z0-9-]+)+\.ts\.net)?$/.test(name);
}
