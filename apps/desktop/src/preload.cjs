/** 每个窗口都带它：自己的向导页拿到 tnaShell，服务器的网页只拿到一个往外说话的 tnaHost。主进程按来源再核对一遍。 */
const { contextBridge, ipcRenderer, webUtils } = require("electron");

if (location.protocol === "file:") {
	contextBridge.exposeInMainWorld("tnaShell", {
		state: () => ipcRenderer.invoke("shell:state"),
		onState: (listener) => ipcRenderer.on("shell:state", (_event, state) => listener(state)),
		act: (name, value) => ipcRenderer.send("shell:act", name, value),
	});
} else {
	contextBridge.exposeInMainWorld("tnaHost", { kind: "desktop", platform: process.platform, tell: (message) => ipcRenderer.send("page:tell", String(message)) });
}

/** 拖进来的是文件夹就当作要添加的仓库；拖文件照旧交给页面 */
const folder = (event) => [...(event.dataTransfer?.items ?? [])].find((item) => item.kind === "file" && item.webkitGetAsEntry()?.isDirectory);
window.addEventListener("dragover", (event) => {
	if (location.protocol === "file:") event.preventDefault();
});
window.addEventListener("drop", (event) => {
	const item = event.isTrusted ? folder(event) : undefined;
	if (location.protocol === "file:" || item) event.preventDefault();
	if (!item) return;
	event.stopPropagation();
	ipcRenderer.send("shell:drop", webUtils.getPathForFile(item.getAsFile()));
}, true);
