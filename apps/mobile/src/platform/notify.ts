/**
 * 提醒。能走系统推送就走推送；没配推送的构建（自己编译的、没有 Google 服务的手机）改由手机隔一阵自己去问，
 * 系统决定多久给一次机会，通常十几分钟到几十分钟。
 */
import * as BackgroundTask from "expo-background-task";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { AppState, Platform } from "react-native";
import { categoryLabel } from "../../../../web/tna/model.js";
import { currentLang, tr } from "../../../../web/tna/i18n.js";
import { freshItems, Store, waitingCount } from "../core/store.ts";
import { applyLang } from "../lang";
import { fetcher, phone, uuid } from "./net";
import { secure, storage } from "./storage";

const TASK = "tna-inbox-check";
const SEEN = "seen";
export type Mode = "push" | "poll";
export interface Opened { server?: string; taskId?: string; itemId?: string }

Notifications.setNotificationHandler({ handleNotification: async () => ({ shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false, shouldSetBadge: true }) });

type Seen = Record<string, string[]>;
const readSeen = async (): Promise<Seen> => {
	try {
		return JSON.parse(await storage.get(SEEN) ?? "{}") as Seen;
	} catch {
		return {};
	}
};

/** 人在应用里看过的，后台就不再提醒 */
export async function markSeen(store: Store): Promise<void> {
	const seen: Seen = {};
	for (const { server, inbox } of store.snapshot().servers) if (inbox) seen[server.id] = inbox.items.map((i) => i.id);
	await storage.set(SEEN, JSON.stringify({ ...await readSeen(), ...seen }));
}

export async function checkInbox(): Promise<void> {
	const store = new Store({ fetch: fetcher, uuid, storage, secure, device: phone });
	await store.load();
	const { settings } = store.snapshot();
	if (!settings.notify) return;
	applyLang(settings.lang);
	const seen = await readSeen();
	await Promise.all(store.connections().map(async (connection) => {
		await connection.refresh();
		const { server, inbox, status } = connection.snapshot();
		if (status !== "live" || !inbox) return;
		for (const item of freshItems(inbox.items, seen[server.id])) {
			await Notifications.scheduleNotificationAsync({
				identifier: `${server.id}:${item.id}`,
				content: { title: categoryLabel(item.category), body: item.title, sound: "default", data: { server: server.id, taskId: item.taskId, itemId: item.id, category: item.category } },
				trigger: Platform.OS === "android" ? { channelId: item.category === "decision" ? "decision" : "default" } : null,
			});
		}
	}));
	await markSeen(store);
	await setBadge(waitingCount(store.snapshot().servers));
}

TaskManager.defineTask(TASK, async () => {
	// 应用开着时由界面自己更新
	if (AppState.currentState === "active") return BackgroundTask.BackgroundTaskResult.Success;
	try {
		await checkInbox();
		return BackgroundTask.BackgroundTaskResult.Success;
	} catch {
		return BackgroundTask.BackgroundTaskResult.Failed;
	}
});

export const setBadge = (count: number): Promise<unknown> => Notifications.setBadgeCountAsync(count).catch(() => false);

async function pushToken(): Promise<string | undefined> {
	const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
	if (!projectId) return undefined;
	try {
		return (await Notifications.getExpoPushTokenAsync({ projectId })).data;
	} catch {
		// 没有 Google 服务的手机、模拟器
		return undefined;
	}
}

/** 正在用哪种方式 */
export const currentMode = async (): Promise<Mode> => (await TaskManager.isTaskRegisteredAsync(TASK) ? "poll" : "push");

/** 返回实际用的方式；人没给权限返回 undefined */
export async function enable(store: Store): Promise<Mode | undefined> {
	if (Platform.OS === "android") {
		await Notifications.setNotificationChannelAsync("decision", { name: tr`等你决定`, importance: Notifications.AndroidImportance.HIGH, lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE });
		await Notifications.setNotificationChannelAsync("default", { name: tr`审阅与其他`, importance: Notifications.AndroidImportance.DEFAULT, lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE });
	}
	const asked = await Notifications.requestPermissionsAsync();
	if (!asked.granted) return undefined;
	const token = await pushToken();
	if (token) {
		const lang = currentLang() === "zh" ? "zh" : "en";
		const results = await Promise.allSettled(store.connections().map((c) => c.registerPush(token, lang)));
		if (results.length > 0 && results.every((r) => r.status === "fulfilled")) {
			await BackgroundTask.unregisterTaskAsync(TASK).catch(() => {});
			return "push";
		}
	}
	await markSeen(store);
	await BackgroundTask.registerTaskAsync(TASK, { minimumInterval: 15 });
	return "poll";
}

export async function disable(store: Store): Promise<void> {
	await BackgroundTask.unregisterTaskAsync(TASK).catch(() => {});
	await Promise.allSettled(store.connections().map((c) => c.unregisterPush()));
	await setBadge(0);
}

/** 点开通知：包括应用没开着时点的那一条 */
export function onOpened(listener: (opened: Opened) => void): () => void {
	const take = (response: Notifications.NotificationResponse | null) => {
		if (!response) return;
		Notifications.clearLastNotificationResponse();
		listener((response.notification.request.content.data ?? {}) as Opened);
	};
	take(Notifications.getLastNotificationResponse());
	const sub = Notifications.addNotificationResponseReceivedListener(take);
	return () => sub.remove();
}
