/** 桌面外壳自己记的东西：连过哪些服务器、窗口在哪、几个开关。凭证不在这里，都在各自的浏览器会话里。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULTS = { servers: [], last: undefined, bounds: {}, keepAwake: true, localUsed: false, toldBackground: false, skippedVersion: undefined };

export function openSettings(file) {
	let data = { ...DEFAULTS };
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (raw && typeof raw === "object") data = { ...data, ...raw };
		if (!Array.isArray(data.servers)) data.servers = [];
		data.servers = data.servers.filter((s) => s && typeof s.id === "string" && (s.id === "local" || (typeof s.url === "string" && URL.canParse(s.url))));
	} catch {
		// 第一次打开，或文件坏了：从头来
	}
	return {
		get: (key) => data[key],
		set(patch) {
			data = { ...data, ...patch };
			mkdirSync(dirname(file), { recursive: true });
			const temp = `${file}.${process.pid}`;
			writeFileSync(temp, JSON.stringify(data, null, "\t"), { mode: 0o600 });
			renameSync(temp, file);
		},
	};
}

/** 上次的位置在拔掉的那块屏幕上时，回到默认位置 */
export function visibleBounds(saved, displays) {
	if (!saved || ![saved.x, saved.y, saved.width, saved.height].every(Number.isFinite)) return undefined;
	const width = Math.max(480, saved.width);
	const height = Math.max(400, saved.height);
	const shown = displays.some(({ workArea: a }) => saved.x + width - 80 > a.x && saved.x + 80 < a.x + a.width && saved.y >= a.y - 10 && saved.y + 40 < a.y + a.height);
	return shown ? { x: saved.x, y: saved.y, width, height } : { width, height };
}
