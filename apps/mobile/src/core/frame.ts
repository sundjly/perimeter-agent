/**
 * 经中转打开网页版：内嵌的网页连不到电脑，就把界面的代码先经加密隧道取到手机上，装进一页交给它，
 * 页面里再自己开一条隧道读写数据。中转自始至终看不到页面，也改不了它。
 */
export interface FramePage { html: string; baseUrl: string }
export interface AppFiles { files: Record<string, string> }

const CSP = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src blob: 'unsafe-inline'; img-src blob: data:; media-src blob:; connect-src wss: ws:; form-action 'none'; base-uri 'none'";

export function framePage({ address, origin, code, to, app }: { address: string; origin: string; code: string; to: string; app: AppFiles }): FramePage {
	// 内容里出现 </script> 也不会提前结束
	const data = JSON.stringify({ address, code, to, files: app.files }).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
	return {
		baseUrl: `${origin}/tna/`,
		html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><meta http-equiv="Content-Security-Policy" content="${CSP}"></head><body><script type="module">
const { address, code, to, files } = ${data};
const tell = (m) => globalThis.tnaHost?.tell(JSON.stringify(m));
try {
	globalThis.tnaShell = { address };
	const url = (text) => URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
	const tunnel = url(files["/tna/tunnel.js"]);
	const { openApp } = await import(url(files["/tna/shell.js"].replace('"./tunnel.js"', JSON.stringify(tunnel))));
	const { createJar } = await import(tunnel);
	history.replaceState(null, "", to);
	await openApp({ address, jar: createJar(), app: { files }, before: (fetch) => fetch("/auth/web?code=" + encodeURIComponent(code)) });
	tell({ type: "opened" });
} catch (err) {
	tell({ type: "failed", reason: String(err?.message ?? err) });
}
</script></body></html>`,
	};
}
