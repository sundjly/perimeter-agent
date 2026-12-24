import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import { DarkTheme, DefaultTheme, NavigationContainer } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import * as Linking from "expo-linking";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { parseOpen } from "../desktop/src/links.js";
import { tr } from "../../web/tna/i18n.js";
import { findItem, waitingCount } from "./src/core/store.ts";
import { applyLang } from "./src/lang";
import { nav, openItem, type Screens } from "./src/nav";
import { unlock } from "./src/platform/lock";
import { onNetworkChange } from "./src/platform/net";
import { enable, markSeen, onOpened, setBadge } from "./src/platform/notify";
import { useShared } from "./src/platform/share";
import { InboxScreen } from "./src/screens/Inbox";
import { ItemScreen } from "./src/screens/Item";
import { NewScreen } from "./src/screens/New";
import { PairScreen } from "./src/screens/Pair";
import { SettingsScreen } from "./src/screens/Settings";
import { TasksScreen } from "./src/screens/Tasks";
import { WebScreen } from "./src/screens/Web";
import { store, useApp } from "./src/store";
import { Button, Icon } from "./src/ui/kit";
import { useTheme } from "./src/ui/theme";

const Stack = createNativeStackNavigator<Screens>();
const Tabs = createBottomTabNavigator();
/** 离开多久以后回来要重新解锁 */
const RELOCK_MS = 60_000;

void SplashScreen.preventAutoHideAsync();
applyLang("auto");

function Home() {
	const theme = useTheme();
	const waiting = waitingCount(useApp().servers);
	const icon = (name: Parameters<typeof Icon>[0]["name"]) => ({ color, size }: { color: string; size: number }) => <Icon name={name} color={color} size={size} />;
	return (
		<Tabs.Navigator screenOptions={{ tabBarActiveTintColor: theme.text, tabBarInactiveTintColor: theme.muted, headerShadowVisible: false, headerStyle: { backgroundColor: theme.bg }, headerTitleAlign: "left", headerTitleStyle: { fontSize: 24, fontWeight: "700" } }}>
			<Tabs.Screen name="Inbox" component={InboxScreen} options={{ title: tr`收件箱`, tabBarIcon: icon("inbox"), tabBarButtonTestID: "tab-inbox", ...(waiting ? { tabBarBadge: waiting, tabBarBadgeStyle: { backgroundColor: theme.needs, color: theme.dark ? "#17171b" : "#fff" } } : {}) }} />
			<Tabs.Screen name="Tasks" component={TasksScreen} options={{ title: tr`任务`, tabBarIcon: icon("tasks"), tabBarButtonTestID: "tab-tasks" }} />
			<Tabs.Screen name="New" component={NewScreen as never} options={{ title: tr`交办`, tabBarIcon: icon("compose"), tabBarButtonTestID: "tab-new" }} />
			<Tabs.Screen name="Settings" component={SettingsScreen} options={{ title: tr`设置`, tabBarIcon: icon("settings"), tabBarButtonTestID: "tab-settings" }} />
		</Tabs.Navigator>
	);
}

/** 盖住内容：上了锁、或在后台（系统会给应用拍一张缩略图） */
function Cover({ onUnlock }: { onUnlock?: () => void }) {
	const theme = useTheme();
	return (
		<View style={[StyleSheet.absoluteFill, { backgroundColor: theme.bg, alignItems: "center", justifyContent: "center", gap: 24 }]}>
			<Icon name="lock" size={44} />
			{onUnlock && <Button kind="primary" title={tr`解锁`} onPress={onUnlock} />}
		</View>
	);
}

function Shell() {
	const theme = useTheme();
	const { ready, servers, settings } = useApp();
	const [locked, setLocked] = useState(false);
	const [front, setFront] = useState(true);
	const [open, setOpen] = useState(false);
	const leftAt = useRef(0);
	/** 界面还没好、或还锁着时点进来的，先记着 */
	const waiting = useRef<(() => void)[]>([]);
	const [, wake] = useState(0);
	const later = (work: () => void) => {
		waiting.current.push(work);
		wake((n) => n + 1);
	};
	/** 解锁框自己也会让应用短暂退到后台，那不算离开 */
	const asking = useRef(false);
	const askUnlock = async () => {
		if (asking.current) return;
		asking.current = true;
		if (await unlock(tr`解锁 TNA`)) setLocked(false);
		asking.current = false;
	};
	const lock = () => {
		setLocked(true);
		void askUnlock();
	};
	const usable = ready && open && !locked;

	useEffect(() => {
		void store.load().then(() => {
			if (store.snapshot().settings.lock) lock();
			store.setActive(true);
			void SplashScreen.hideAsync();
			// 系统推送的令牌会变，每次打开都重新登记一遍
			if (store.snapshot().settings.notify) void enable(store).catch(() => {});
		});
		const sub = AppState.addEventListener("change", (state) => {
			setFront(state === "active");
			if (state === "active") {
				if (store.snapshot().settings.lock && leftAt.current && Date.now() - leftAt.current > RELOCK_MS) lock();
				leftAt.current = 0;
				store.setActive(true);
			} else if (state === "background") {
				if (!asking.current) leftAt.current = Date.now();
				store.setActive(false);
				void markSeen(store);
			}
		});
		const offNetwork = onNetworkChange(() => store.networkChanged());
		return () => { sub.remove(); offNetwork(); };
	}, []);
	applyLang(settings.lang);

	const total = waitingCount(servers);
	useEffect(() => { if (ready) void setBadge(total); }, [ready, total]);

	useEffect(() => onOpened(({ server, taskId, itemId }) => later(async () => {
		const id = server ?? store.connections()[0]?.snapshot().server.id;
		const connection = id && store.connection(id);
		if (!connection) return;
		await connection.refresh();
		const snapshot = connection.snapshot();
		const item = (itemId && findItem(snapshot, itemId)) || snapshot.inbox?.items.find((i) => i.taskId === taskId);
		if (item) openItem(id, item);
		else if (taskId) nav.navigate("Web", { server: id, to: `#/task/${encodeURIComponent(taskId)}` });
		else nav.navigate("Tabs", { screen: "Inbox" });
	})), []);
	useShared((text) => later(() => nav.navigate("Tabs", { screen: "New", params: { text } } as never)));
	const link = Linking.useURL();
	useEffect(() => {
		if (!link || !/^tna:/i.test(link)) return;
		const page = parseOpen(link);
		later(() => {
			const first = store.connections()[0]?.snapshot().server.id;
			if (page && first) nav.navigate("Web", { server: first, to: page });
			else if (!page) nav.navigate("Pair", { link });
		});
	}, [link]);
	// 上面几处记下的，等能用了再做。每次重画都看一眼
	useEffect(() => { if (usable) for (const work of waiting.current.splice(0)) work(); });

	if (!ready) return null;
	const base = theme.dark ? DarkTheme : DefaultTheme;
	return (
		<View style={{ flex: 1, backgroundColor: theme.bg }}>
			<StatusBar style="auto" />
			<NavigationContainer ref={nav} onReady={() => setOpen(true)} key={settings.lang} theme={{ ...base, colors: { ...base.colors, background: theme.bg, card: theme.bg, text: theme.text, border: theme.line, primary: theme.focus } }}>
				<Stack.Navigator initialRouteName={servers.length ? "Tabs" : "Pair"} screenOptions={{ headerShadowVisible: false, headerStyle: { backgroundColor: theme.bg }, headerBackButtonDisplayMode: "minimal" }}>
					<Stack.Screen name="Tabs" component={Home} options={{ headerShown: false }} />
					<Stack.Screen name="Item" component={ItemScreen} options={{ title: "" }} />
					<Stack.Screen name="Web" component={WebScreen} options={({ route }) => ({ title: route.params.title ?? "" })} />
					<Stack.Screen name="Pair" component={PairScreen} options={{ title: "", headerShown: servers.length > 0 }} />
				</Stack.Navigator>
			</NavigationContainer>
			{(locked || (settings.lock && !front)) && <Cover {...(locked ? { onUnlock: () => void askUnlock() } : {})} />}
		</View>
	);
}

export default function App() {
	return <SafeAreaProvider><Shell /></SafeAreaProvider>;
}
