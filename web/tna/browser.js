/** 局域网直连是 http，浏览器当它不安全，crypto.randomUUID 与 navigator.clipboard 都不给用。这里各备一条路。 */
export const uuid = () => {
	if (crypto.randomUUID) return crypto.randomUUID();
	const b = crypto.getRandomValues(new Uint8Array(16));
	b[6] = (b[6] & 0x0f) | 0x40;
	b[8] = (b[8] & 0x3f) | 0x80;
	return [...b].map((x) => x.toString(16).padStart(2, "0")).join("").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
};

/** 要在点击里直接调用。复制不成就抛错 */
export async function writeClipboard(text) {
	if (navigator.clipboard) return navigator.clipboard.writeText(text);
	const back = document.activeElement;
	const box = document.createElement("textarea");
	box.value = text;
	box.readOnly = true;
	box.style.cssText = "position:fixed;opacity:0;inset:0 auto auto 0";
	// 打开的对话框之外选不中文字
	(back?.closest?.("dialog[open]") ?? document.body).append(box);
	box.select();
	const ok = document.execCommand("copy");
	box.remove();
	back?.focus?.();
	if (!ok) throw new Error("copy failed");
}
