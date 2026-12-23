import Constants from "expo-constants";
import { useEffect, useState } from "react";
import { Alert, Linking, Platform, ScrollView, Switch, View } from "react-native";
import { LANGS, tr } from "../../../../web/tna/i18n.js";
import { isRelay, shown } from "../../../desktop/src/links.js";
import type { Snapshot } from "../core/connection.ts";
import { useGo } from "../nav";
import { canLock, unlock } from "../platform/lock";
import { currentMode, disable, enable, type Mode } from "../platform/notify";
import { store, useApp } from "../store";
import { Button, Card, Chip, Dot, Icon, Notice, Row, T } from "../ui/kit";
import { useTheme } from "../ui/theme";

const SITE = "https://github.com/sundjly/perimeter-agent";

function ServerCard({ snapshot, last }: { snapshot: Snapshot; last: boolean }) {
	const theme = useTheme();
	const go = useGo();
	const { server, status, url, me } = snapshot;
	const [color, text] = ({ live: [theme.pass, tr`已连接`], connecting: [theme.muted, tr`正在连接…`], offline: [theme.bad, tr`连不上`], removed: [theme.bad, tr`要重新配对`] } as const)[status];
	const remove = () => Alert.alert(tr`移除 ${server.name}？`, tr`这台手机会退出登录，存在手机里的内容也会删掉。`, [
		{ text: tr`取消`, style: "cancel" }, { text: tr`移除`, style: "destructive", onPress: () => void store.remove(server.id) },
	]);
	return (
		<Row last={last}>
			<Icon name="computer" color={theme.muted} />
			<View style={{ flex: 1, gap: 2 }}>
				<T weight="600">{server.name}</T>
				<View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}><Dot color={color} /><T size={13} tone="muted">{[text, me?.actor].filter(Boolean).join(" · ")}</T></View>
				{status === "live" && url ? <T size={12} tone="muted" numberOfLines={1}>{isRelay(url) ? `${tr`经中转 ${shown(url)}`} · ${tr`端到端加密`}` : shown(url)}</T> : null}
				<View style={{ flexDirection: "row", gap: 20 }}>
					{status === "removed" ? <Button kind="link" title={tr`重新配对`} onPress={() => go.navigate("Pair")} /> : <Button kind="link" title={tr`打开完整界面`} onPress={() => go.navigate("Web", { server: server.id, to: "#/cockpit", title: server.name })} />}
					<Button kind="link" title={tr`移除`} onPress={remove} />
				</View>
			</View>
		</Row>
	);
}

export function SettingsScreen() {
	const theme = useTheme();
	const go = useGo();
	const { servers, settings } = useApp();
	const [mode, setMode] = useState<Mode>();
	const [lockable, setLockable] = useState(false);
	const [error, setError] = useState("");
	useEffect(() => { void canLock().then(setLockable);
		if (settings.notify) void currentMode().then(setMode);
	}, []);
	const toggleNotify = async (on: boolean) => {
		setError("");
		if (!on) {
			await store.set({ notify: false });
			setMode(undefined);
			return void disable(store);
		}
		const used = await enable(store).catch(() => undefined);
		setMode(used);
		await store.set({ notify: used !== undefined });
		if (!used) setError(tr`系统没有允许通知。请到手机的「设置」里给 TNA 打开。`);
	};
	const toggleLock = async (on: boolean) => {
		if (await unlock(on ? tr`打开应用锁` : tr`关闭应用锁`)) await store.set({ lock: on });
	};
	const heading = (text: string) => <T size={14} weight="600" tone="muted" style={{ marginLeft: 4, marginBottom: 6 }}>{text}</T>;
	return (
		<ScrollView style={{ backgroundColor: theme.bg }} contentContainerStyle={{ padding: 16, gap: 24, paddingBottom: 40 }} contentInsetAdjustmentBehavior="automatic">
			<View>
				{heading(tr`连着的电脑和服务器`)}
				<Card>{servers.map((s) => <ServerCard key={s.server.id} snapshot={s} last={false} />)}<Row last onPress={() => go.navigate("Pair")}><Icon name="scan" color={theme.focus} /><T style={{ color: theme.focus }} weight="600">{tr`再连一台`}</T></Row></Card>
			</View>
			<View>
				{heading(tr`提醒`)}
				<Card><Row last><View style={{ flex: 1 }}><T>{tr`有事等我时通知`}</T><T size={13} tone="muted">{mode === "poll" ? tr`这个版本没有接入系统推送，由手机隔一阵检查一次，可能晚十几分钟到几十分钟。` : tr`通知只说有哪类事，不带任务内容。点开就到那件事。`}</T></View><Switch testID="notify" accessibilityLabel={tr`有事等我时通知`} value={settings.notify} onValueChange={(on) => void toggleNotify(on)} /></Row></Card>
				{error ? <View style={{ padding: 8, gap: 4 }}><Notice>{error}</Notice><Button kind="link" title={tr`打开系统设置`} onPress={() => void Linking.openSettings()} style={{ alignSelf: "flex-start" }} /></View> : null}
			</View>
			<View>
				{heading(tr`安全`)}
				<Card><Row last><View style={{ flex: 1 }}><T>{Platform.OS === "ios" ? tr`打开时要面容或指纹` : tr`打开时要指纹或锁屏密码`}</T><T size={13} tone="muted">{lockable ? tr`离开一分钟后再回来也要。` : tr`先给手机设锁屏密码才能用。`}</T></View><Switch accessibilityLabel={tr`应用锁`} disabled={!lockable} value={settings.lock} onValueChange={(on) => void toggleLock(on)} /></Row></Card>
			</View>
			<View style={{ gap: 6 }}>
				{heading(tr`语言`)}
				<View style={{ flexDirection: "row", gap: 8 }}>{(["auto", "zh", "en"] as const).map((lang) => <Chip key={lang} title={LANGS[lang]} on={settings.lang === lang} onPress={() => void store.set({ lang })} />)}</View>
			</View>
			<View style={{ alignItems: "center" }}><T size={13} tone="muted">{`TNA ${Constants.expoConfig?.version ?? ""}`}</T><Button kind="link" title={tr`使用说明与源代码`} onPress={() => void Linking.openURL(SITE)} /></View>
		</ScrollView>
	);
}
