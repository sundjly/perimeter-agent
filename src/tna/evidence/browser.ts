/**
 * 截图用的浏览器。经调试管道（--remote-debugging-pipe）直接说 CDP：不开调试端口，也不需要额外依赖。
 * 优先用 Playwright 装好的 Chromium，其次系统里的 Chrome / Chromium / Edge。
 *
 * 页面是待审阅的代码，不可信：只许访问预览自己的地址。代理指向黑洞管住全部流量（含弹窗、
 * WebSocket、service worker），Fetch 拦截负责记下被拦的是谁。
 */
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Viewport } from "./ports.ts";

export interface Shot {
	png: Buffer;
	/** 主文档的状态码；没拿到为 0 */
	status: number;
	/** 被拦下的出站地址（只留主机名） */
	blocked: string[];
	/** 页面自己抛出的脚本错误 */
	errors: string[];
}

export interface ShotRequest { url: string; viewport: Viewport; waitMs: number; timeoutMs: number; signal: AbortSignal }
/** 一次操作：打开、点、输入、按键、滚动、改窗口大小、拍照 */
export interface Act { do: "open" | "click" | "type" | "press" | "scroll" | "size" | "wait" | "shot"; /** 网址、要点的字或选择器、按键名 */ on?: string; text?: string; width?: number; height?: number }
export interface Page {
	act(step: Act): Promise<Buffer | undefined>;
	/** 眼前这一屏：看得到的字，和能点的东西 */
	see(): Promise<string>;
	close(): Promise<void>;
}
export interface Browser {
	shoot(request: ShotRequest): Promise<Shot>;
	/** 像人一样用：留着登录与页面状态，直到 close */
	visit?(viewport: Viewport): Promise<Page>;
	close(): Promise<void>;
}
/** 只放行 origin 这一个来源；没有可用的浏览器返回 undefined */
export type BrowserLauncher = (origin: string) => Promise<Browser | undefined>;

const NAMES = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge-stable", "microsoft-edge", "msedge"];
const APPS = [
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

/** 长页面最多截这么多屏：再长的图审阅时也看不过来 */
const MAX_SCREENS = 4;
const MAX_PNG = 8 * 1024 * 1024;

const executable = (path: string): boolean => {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

export async function findBrowser(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
	const chosen = env.TNA_BROWSER;
	if (chosen) return executable(chosen) ? chosen : undefined;
	try {
		// 可选依赖：装了才有。名字放进变量，类型检查就不会要求它存在
		const name = "playwright";
		const loaded = await import(name) as { chromium?: { executablePath(): string }; default?: { chromium?: { executablePath(): string } } };
		const path = (loaded.chromium ?? loaded.default?.chromium)?.executablePath();
		if (path && executable(path)) return path;
	} catch {
		// 没装 Playwright，或装了但没下载浏览器
	}
	const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
	return [...dirs.flatMap((d) => NAMES.map((n) => join(d, n))), ...APPS, ...APPS.map((a) => join(homedir(), a))].find(executable);
}

type Params = Record<string, unknown>;
interface Message { id?: number; method?: string; params?: Params; sessionId?: string; result?: Params; error?: { message: string } }

/** 调试管道：每条消息以 \0 结尾 */
class Pipe {
	#write: Writable;
	#next = 0;
	#waiting = new Map<number, { resolve: (v: Params) => void; reject: (e: Error) => void }>();
	#listeners = new Set<(m: Message) => void>();
	#rest = "";

	constructor(child: ChildProcess) {
		this.#write = child.stdio[3] as Writable;
		const read = child.stdio[4] as Readable;
		read.setEncoding("utf8");
		read.on("data", (chunk: string) => {
			const parts = (this.#rest + chunk).split("\0");
			this.#rest = parts.pop()!;
			for (const part of parts) this.#receive(JSON.parse(part) as Message);
		});
		const fail = () => this.#fail();
		read.on("error", fail);
		this.#write.on("error", fail);
		child.on("exit", fail);
		child.on("error", fail);
	}

	#fail(): void {
		for (const w of this.#waiting.values()) w.reject(new Error("浏览器意外退出"));
		this.#waiting.clear();
	}

	#receive(m: Message): void {
		if (m.id === undefined) {
			for (const listener of this.#listeners) listener(m);
			return;
		}
		const waiter = this.#waiting.get(m.id);
		this.#waiting.delete(m.id);
		if (m.error) waiter?.reject(new Error(m.error.message));
		else waiter?.resolve(m.result ?? {});
	}

	send(method: string, params: Params = {}, sessionId?: string): Promise<Params> {
		const id = ++this.#next;
		return new Promise((resolve, reject) => {
			this.#waiting.set(id, { resolve, reject });
			this.#write.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
		});
	}

	on(listener: (m: Message) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
}

const LOOPBACK_NAMES = ["127.0.0.1", "localhost", "[::1]"];

/** 预览可能同时用 localhost 与 127.0.0.1 称呼自己；端口必须一致 */
function permitted(url: string, port: string): boolean {
	if (/^(data|blob|about):/.test(url)) return true;
	if (!URL.canParse(url)) return false;
	const u = new URL(url);
	return ["http:", "ws:"].includes(u.protocol) && LOOPBACK_NAMES.includes(u.hostname) && u.port === port;
}

export function launcher(path?: string): BrowserLauncher {
	return async (origin) => {
		const bin = path ?? await findBrowser();
		if (!bin) return undefined;
		const { port } = new URL(origin);
		const home = mkdtempSync(join(tmpdir(), `tna-evidence-${process.pid}-browser-`));
		const child = spawn(bin, [
			"--headless=new", "--remote-debugging-pipe", `--user-data-dir=${home}`,
			"--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-background-networking",
			"--disable-component-update", "--disable-default-apps", "--mute-audio", "--hide-scrollbars", "--force-color-profile=srgb",
			// 隐式的「回环不走代理」也要去掉，否则页面够得着本机别的服务（包括 TNA 自己）
			"--proxy-server=http://127.0.0.1:9", `--proxy-bypass-list=<-loopback>;${LOOPBACK_NAMES.map((n) => `${n}:${port}`).join(";")}`,
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
			// Chromium 的沙箱不能以 root 运行
			...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
			"about:blank",
		], { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, LANG: "zh_CN.UTF-8" } });
		const exited = new Promise<void>((r) => {
			child.on("exit", () => r());
			child.on("error", () => r());
		});
		const pipe = new Pipe(child);
		const close = async () => {
			if (child.pid) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					// 已经退出
				}
			}
			await exited;
			rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		};
		let timer: NodeJS.Timeout | undefined;
		try {
			await Promise.race([pipe.send("Browser.getVersion"), new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("浏览器启动超时")), 20_000); })]);
			await pipe.send("Browser.setDownloadBehavior", { behavior: "deny" });
		} catch (err) {
			await close();
			throw err;
		} finally {
			clearTimeout(timer);
		}
		return { shoot: (request) => shoot(pipe, request, port), visit: (viewport) => visit(pipe, viewport, port), close };
	};
}

const KEYS: Record<string, { code: string; key: number; text?: string }> = {
	Enter: { code: "Enter", key: 13, text: "\r" }, Escape: { code: "Escape", key: 27 }, Tab: { code: "Tab", key: 9 }, Backspace: { code: "Backspace", key: 8 },
	ArrowDown: { code: "ArrowDown", key: 40 }, ArrowUp: { code: "ArrowUp", key: 38 }, ArrowLeft: { code: "ArrowLeft", key: 37 }, ArrowRight: { code: "ArrowRight", key: 39 },
};

/** 在页面里找人说的那个东西：先当选择器，再按看得见的字找，越短越贴切 */
const FIND = `(want) => {
	const shown = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
	let hit; try { hit = [...document.querySelectorAll(want)].find(shown); } catch {}
	if (!hit) {
		const w = want.trim().toLowerCase();
		const name = (e) => [e.innerText, e.value && /^(button|submit)$/.test(e.type) ? e.value : "", e.getAttribute("aria-label"), e.placeholder, e.title, e.name, ...[...(e.labels || [])].map((l) => l.innerText)].filter(Boolean).map((t) => t.trim().toLowerCase());
		const rank = (e) => Math.min(...name(e).map((t) => t === w ? 0 : t.includes(w) ? 1 + t.length : Infinity), Infinity);
		const pick = (all) => all.filter(shown).map((e) => [rank(e), e]).filter(([r]) => r < Infinity).sort((a, b) => a[0] - b[0])[0]?.[1];
		hit = pick([...document.querySelectorAll("a,button,input,textarea,select,summary,label,[role],[onclick],[tabindex],[contenteditable]")]) || pick([...document.querySelectorAll("body *")]);
	}
	if (!hit) return null;
	hit.scrollIntoView({ block: "center" });
	const r = hit.getBoundingClientRect();
	return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}`;
const SEE = `(() => {
	const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && getComputedStyle(e).visibility !== "hidden"; };
	const things = [...document.querySelectorAll("a,button,input,textarea,select,summary,[role=button],[role=tab]")].filter(shown).slice(0, 60)
		.map((e) => e.tagName.toLowerCase() + (e.disabled ? "(disabled)" : "") + ": " + (e.innerText || e.getAttribute("aria-label") || e.placeholder || e.value || e.name || "").trim().replace(/\\s+/g, " ").slice(0, 60));
	return location.href + "\\n" + document.title + "\\n\\n" + document.body.innerText.trim().slice(0, 5000) + "\\n\\n[controls on screen]\\n" + things.join("\\n");
})()`;

async function visit(pipe: Pipe, first: Viewport, port: string): Promise<Page> {
	const { browserContextId } = await pipe.send("Target.createBrowserContext");
	const { targetId } = await pipe.send("Target.createTarget", { url: "about:blank", browserContextId });
	const { sessionId } = await pipe.send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
	const send = (method: string, params: Params = {}) => Promise.race([
		pipe.send(method, params, sessionId), new Promise<never>((_, fail) => setTimeout(() => fail(new Error("页面没有反应")), 20_000).unref()),
	]);
	const errors: string[] = [];
	const off = pipe.on((m) => {
		if (m.sessionId !== sessionId || !m.params) return;
		const p = m.params as { [k: string]: any };
		if (m.method === "Fetch.requestPaused") {
			const ok = permitted(String(p.request.url), port);
			void send(ok ? "Fetch.continueRequest" : "Fetch.failRequest", { requestId: p.requestId, ...(ok ? {} : { errorReason: "BlockedByClient" }) }).catch(() => {});
		} else if (m.method === "Page.javascriptDialogOpening") {
			errors.push(`[dialog] ${String(p.message).slice(0, 200)}`);
			void send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
		} else if (m.method === "Runtime.exceptionThrown") errors.push(String(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "").split("\n")[0]!.slice(0, 200));
	});
	const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const size = (width: number, height: number) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: width < 600 });
	const run = async (expression: string): Promise<unknown> => ((await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result as { value?: unknown } | undefined)?.value;
	await Promise.all([send("Page.enable"), send("Runtime.enable"), send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }), size(first.width, first.height)]);
	const click = async (on: string) => {
		const at = await run(`(${FIND})(${JSON.stringify(on)})`) as { x: number; y: number } | null;
		if (!at) throw new Error(`页面上找不到：${on}`);
		await pause(120);
		for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
	};
	return {
		act: async (step) => {
			if (step.do === "open") {
				if (!permitted(step.on ?? "", port)) throw new Error("只能打开本机的地址");
				const nav = await send("Page.navigate", { url: step.on });
				if (nav.errorText) throw new Error(`页面打不开：${String(nav.errorText)}`);
				await pause(1500);
			} else if (step.do === "click") await click(step.on ?? "");
			else if (step.do === "type") {
				if (step.on) await click(step.on);
				await send("Input.insertText", { text: step.text ?? "" });
			} else if (step.do === "press") {
				const name = step.on ?? "Enter";
				const k = KEYS[name] ?? { code: `Key${name.toUpperCase()}`, key: name.toUpperCase().charCodeAt(0), text: name };
				const params = { key: name, code: k.code, windowsVirtualKeyCode: k.key };
				await send("Input.dispatchKeyEvent", { type: "keyDown", ...params, ...(k.text ? { text: k.text } : {}) });
				await send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
			} else if (step.do === "scroll") {
				if (step.on) await run(`(${FIND})(${JSON.stringify(step.on)})`);
				else await run(`(() => { const h = innerHeight * .8; scrollBy(0, h); for (const e of document.querySelectorAll("main,section,div")) if (e.scrollHeight > e.clientHeight + 40 && e.clientHeight > innerHeight / 2 && /auto|scroll/.test(getComputedStyle(e).overflowY)) { e.scrollBy(0, h); break; } })()`);
			} else if (step.do === "size") await size(Math.min(1600, Math.max(320, step.width ?? 1280)), Math.min(1200, Math.max(480, step.height ?? 800)));
			else if (step.do === "wait") await pause(Math.min(15_000, Number(step.text ?? 1) * 1000 || 1000));
			else if (step.do === "shot") return Buffer.from(String((await send("Page.captureScreenshot", { format: "png" })).data), "base64");
			await pause(350);
			return undefined;
		},
		see: async () => `${String(await run(SEE) ?? "")}${errors.length ? `\n\n[page errors]\n${errors.splice(0).join("\n")}` : ""}`,
		close: async () => {
			off();
			await pipe.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
		},
	};
}

async function shoot(pipe: Pipe, request: ShotRequest, port: string): Promise<Shot> {
	const { viewport, signal } = request;
	const { browserContextId } = await pipe.send("Target.createBrowserContext");
	const blocked = new Set<string>();
	const errors: string[] = [];
	let status = 0;
	let off = () => {};
	let timer: NodeJS.Timeout | undefined;
	try {
		const { targetId } = await pipe.send("Target.createTarget", { url: "about:blank", browserContextId });
		const { sessionId } = await pipe.send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
		const send = (method: string, params: Params = {}) => pipe.send(method, params, sessionId);
		let loaded = () => {};
		const load = new Promise<void>((r) => { loaded = r; });
		off = pipe.on((m) => {
			if (m.sessionId !== sessionId || !m.params) return;
			const p = m.params as { [k: string]: any };
			if (m.method === "Fetch.requestPaused") {
				const url = String(p.request.url);
				if (permitted(url, port)) void send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
				else {
					blocked.add(URL.canParse(url) ? new URL(url).hostname : "（未知地址）");
					void send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
				}
			} else if (m.method === "Page.loadEventFired") loaded();
			else if (m.method === "Page.javascriptDialogOpening") void send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
			else if (m.method === "Network.responseReceived" && p.type === "Document" && !status) status = Number(p.response.status);
			else if (m.method === "Runtime.exceptionThrown" && errors.length < 5) {
				errors.push(String(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "").split("\n")[0]!.slice(0, 200));
			}
		});
		await Promise.all([
			send("Page.enable"), send("Network.enable"), send("Runtime.enable"), send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }),
			send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.width < 600 }),
			send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: "light" }] }),
		]);
		const work = async (): Promise<Buffer> => {
			const nav = await send("Page.navigate", { url: request.url });
			if (nav.errorText) throw new Error(`页面打不开：${String(nav.errorText)}`);
			await load;
			await new Promise((r) => setTimeout(r, request.waitMs));
			const metrics = await send("Page.getLayoutMetrics") as { cssContentSize?: { height: number } };
			const full = Math.min(Math.ceil(metrics.cssContentSize?.height ?? 0), viewport.height * MAX_SCREENS);
			const grab = async (height: number) => {
				const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: viewport.width, height, scale: 1 } });
				return Buffer.from(String(data), "base64");
			};
			const png = await grab(Math.max(full, viewport.height));
			return png.length <= MAX_PNG ? png : grab(viewport.height);
		};
		const png = await Promise.race([work(), new Promise<never>((_, fail) => {
			timer = setTimeout(() => fail(new Error("页面加载超时")), request.timeoutMs);
			signal.addEventListener("abort", () => fail(new Error("已中止")), { once: true });
		})]);
		if (png.length > MAX_PNG) throw new Error("截图过大");
		return { png, status, blocked: [...blocked], errors };
	} finally {
		clearTimeout(timer);
		off();
		await pipe.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
	}
}
