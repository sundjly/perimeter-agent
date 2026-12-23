/**
 * 自动更新：从 GitHub 发布页下载，装之前先停好本机服务。
 * macOS 只允许签过名的应用自己换掉自己；没签名的构建改成提示去下载。
 */
import { execFile } from "node:child_process";
import { app, shell } from "electron";
import { newer } from "./version.js";

const REPO = "sundjly/perimeter-agent";
const EVERY = 6 * 60 * 60_000;

async function canReplaceItself() {
	if (!app.isPackaged) return false;
	if (process.platform !== "darwin") return true;
	const out = await new Promise((done) => execFile("codesign", ["-dv", app.getPath("exe")], (_err, _stdout, stderr) => done(stderr ?? "")));
	return /TeamIdentifier=(?!not set)\S/.test(out);
}

/** onChange(state)：state = { status: idle|checking|ready|available|error, version? } */
export function createUpdater(onChange) {
	let state = { status: "idle" };
	let auto;
	const set = (next) => onChange((state = next));

	async function engine() {
		if (auto !== undefined) return auto;
		if (!(await canReplaceItself())) return (auto = null);
		const { default: { autoUpdater } } = await import("electron-updater");
		autoUpdater.autoDownload = true;
		autoUpdater.autoInstallOnAppQuit = true;
		autoUpdater.logger = null;
		autoUpdater.on("update-downloaded", ({ version }) => set({ status: "ready", version }));
		autoUpdater.on("error", () => state.status !== "ready" && set({ status: "error" }));
		return (auto = autoUpdater);
	}

	async function byHand() {
		const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: "application/vnd.github+json", "user-agent": "tna-desktop" }, signal: AbortSignal.timeout(15_000) });
		// 还没有任何发布
		if (res.status === 404) return undefined;
		if (!res.ok) throw new Error(String(res.status));
		const version = String((await res.json()).tag_name ?? "").replace(/^v/, "");
		return newer(version, app.getVersion()) ? version : undefined;
	}

	/** 返回检查后的状态；下载在后台继续 */
	async function check() {
		if (state.status === "ready" || state.status === "checking") return state;
		set({ status: "checking" });
		try {
			const updater = await engine();
			if (updater) {
				const found = await updater.checkForUpdates();
				if (state.status === "checking") set(found?.isUpdateAvailable ? { status: "downloading", version: found.updateInfo.version } : { status: "idle" });
			} else {
				const version = app.isPackaged ? await byHand() : undefined;
				set(version ? { status: "available", version } : { status: "idle" });
			}
		} catch {
			set({ status: "error" });
		}
		return state;
	}

	return {
		get state() { return state; },
		check,
		watch() {
			if (!app.isPackaged) return;
			void check();
			setInterval(() => void check(), EVERY).unref();
		},
		install: () => auto?.quitAndInstall(false, true),
		download: () => shell.openExternal(`https://github.com/${REPO}/releases/latest`),
	};
}
