/** 手机推送的开关。要 https（或本机）、浏览器支持、部署方配了密钥，三样齐了才出现。 */
import { currentLang } from "./i18n.js";

const bytes = (b64) => Uint8Array.from(atob(b64.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const same = (a, b) => a?.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);

export function createPush({ api, onOpen }) {
	const supported = window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && Boolean(window.Notification);
	let key;
	let subscription;
	if (supported) navigator.serviceWorker.addEventListener("message", (e) => e.data?.type === "tna-open" && onOpen(e.data.category));

	async function register() {
		await navigator.serviceWorker.register("/tna/sw.js", { scope: "/tna/" });
		// 页面可能不在它的作用域里（从 / 打开），所以不能等 ready
		const reg = await navigator.serviceWorker.getRegistration("/tna/");
		if (!reg.active) await new Promise((resolve) => (reg.installing ?? reg.waiting).addEventListener("statechange", (e) => e.target.state === "activated" && resolve()));
		return reg;
	}
	async function send(sub) {
		const { endpoint, keys } = sub.toJSON();
		await api.write("/push/subscriptions", { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, lang: currentLang() });
		subscription = sub;
	}
	return {
		/** 服务端没配密钥时整行不出现 */
		ready: () => supported && Boolean(key),
		blocked: () => window.Notification?.permission === "denied",
		on: () => Boolean(subscription),
		/** 登录后调用：这台设备之前订阅过的，跟到现在这个人名下 */
		async load() {
			if (!supported) return;
			const { publicKey } = await api.get("/push");
			key = publicKey && bytes(publicKey);
			if (!key) return;
			const sub = await (await navigator.serviceWorker.getRegistration("/tna/"))?.pushManager.getSubscription();
			if (!sub) return;
			// 部署方换过密钥：旧订阅收不到了
			if (same(sub.options.applicationServerKey, key)) await send(sub);
			else await sub.unsubscribe();
		},
		async enable() {
			if ((await Notification.requestPermission()) !== "granted") return false;
			const reg = await register();
			await send(await reg.pushManager.getSubscription() ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
			return true;
		},
		async disable() {
			const sub = subscription;
			if (!sub) return;
			subscription = undefined;
			await Promise.allSettled([api.write("/push/unsubscribe", { endpoint: sub.endpoint }), sub.unsubscribe()]);
		},
		test: async () => (await api.write("/push/test")).devices,
	};
}
