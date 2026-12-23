/** 唯一的建节点入口：字符串一律走文本节点，服务端内容永远不被当成标记解析。 */

export function h(tag, props, ...children) {
	const el = document.createElement(tag);
	// value 最后设：select 要先有选项才选得中
	const { value: initial, ...rest } = props ?? {};
	for (const [name, value] of Object.entries(rest)) {
		if (value === undefined || value === null || value === false) continue;
		if (name === "on") for (const [type, fn] of Object.entries(value)) el.addEventListener(type, fn);
		else if (name === "data") Object.assign(el.dataset, value);
		// 图形的位置和长度：走 CSSOM，不写内联样式（CSP 不放行）
		else if (name === "vars") for (const [key, v] of Object.entries(value)) el.style.setProperty(key, v);
		else el[name] = value;
	}
	append(el, children);
	if (initial !== undefined && initial !== null) el.value = initial;
	return el;
}

export function append(el, children) {
	for (const child of children) {
		if (child === undefined || child === null || child === false || child === "") continue;
		if (Array.isArray(child)) append(el, child);
		else if (child instanceof Node) el.append(child);
		else {
			const text = document.createTextNode("");
			text.textContent = String(child);
			el.append(text);
		}
	}
}

/** 整页跳走。只去本站的路径或 https 地址，别的（javascript:、//别处）不去并返回 false */
export function visit(url) {
	const own = /^\/(?![/\\])/.test(url);
	if (!own && !(URL.canParse(url) && new URL(url).protocol === "https:")) return false;
	h("a", { href: url }).click();
	return true;
}

/** 把一次性 code 交给本机的命令行；主机写死，端口只收数字 */
export function visitLocal(port, params) {
	const n = Number(port);
	if (!Number.isInteger(n) || n < 1024 || n > 65535) return false;
	h("a", { href: `http://127.0.0.1:${n}/?${new URLSearchParams(params)}` }).click();
	return true;
}

/** 图标是页面里写死的 SVG，按名字克隆；对读屏隐藏，含义由旁边的文字或 aria-label 说明 */
export function icon(name) {
	const source = document.getElementById("icons").content.querySelector(`[data-name="${name}"]`);
	const svg = document.importNode(source, true);
	svg.classList.add("icon");
	svg.ariaHidden = "true";
	return svg;
}
