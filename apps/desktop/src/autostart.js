/** 登录后自动在后台启动。macOS 与 Windows 用系统接口，Linux 按 XDG 约定放一个 desktop 文件。 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { app } from "electron";

const linuxFile = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "autostart/tna.desktop");
/** AppImage 每次挂载的路径都不同，要用它自己的文件 */
const target = () => process.env.APPIMAGE ?? app.getPath("exe");

export function autostart() {
	if (process.platform === "linux") return existsSync(linuxFile());
	return app.getLoginItemSettings(process.platform === "win32" ? { args: ["--hidden"] } : undefined).openAtLogin;
}

export function setAutostart(on) {
	if (process.platform !== "linux") return app.setLoginItemSettings({ openAtLogin: on, args: ["--hidden"] });
	if (!on) return rmSync(linuxFile(), { force: true });
	mkdirSync(dirname(linuxFile()), { recursive: true });
	writeFileSync(linuxFile(), `[Desktop Entry]\nType=Application\nName=TNA\nExec="${target().replace(/["\\`$]/g, "\\$&")}" --hidden\nX-GNOME-Autostart-enabled=true\n`);
}
