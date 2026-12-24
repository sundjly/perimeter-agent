import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import * as Haptics from "expo-haptics";
import { useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { parseTarget, shown, type Target } from "../../../desktop/src/links.js";
import { tr } from "../../../../web/tna/i18n.js";
import type { Screens } from "../nav";
import { Scanner } from "../platform/Scanner";
import { enable } from "../platform/notify";
import { store, useApp } from "../store";
import { Button, Field, Notice, T } from "../ui/kit";
import { useTheme } from "../ui/theme";

const parse = (text: string): Target | undefined => {
	try {
		return parseTarget(text);
	} catch {
		throw new Error(tr`公网地址必须是 https`);
	}
};

export function PairScreen({ route, navigation }: NativeStackScreenProps<Screens, "Pair">) {
	const theme = useTheme();
	const insets = useSafeAreaInsets();
	const first = useApp().servers.length === 0;
	const [address, setAddress] = useState("");
	const [code, setCode] = useState("");
	const [found, setFound] = useState<Target>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const connect = async (target: Target) => {
		setBusy(true);
		setError("");
		try {
			await store.add(target);
			void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
			// 已经开了提醒的，新加的这台也要登记
			if (store.snapshot().settings.notify) void enable(store).catch(() => {});
			navigation.reset({ index: 0, routes: [{ name: "Tabs" }] });
		} catch (err) {
			setError((err as Error).message);
			setFound(undefined);
		} finally {
			setBusy(false);
		}
	};
	const scanned = (text: string): boolean => {
		let target: Target | undefined;
		try {
			target = parse(text);
		} catch (err) {
			setError((err as Error).message);
			return false;
		}
		if (!target?.code) {
			setError(tr`这不是 TNA 的配对码。`);
			return false;
		}
		void connect(target);
		return true;
	};
	// 从别处点开的 tna:// 链接：网页也能发起，所以要人看清地址再点一下
	const link = route.params?.link;
	useEffect(() => {
		if (!link) return;
		try {
			const target = parse(link);
			if (target?.code) setFound(target);
			else setError(tr`这不是 TNA 的配对码。`);
		} catch (err) {
			setError((err as Error).message);
		}
	}, [link]);
	const manual = () => {
		try {
			const target = parse(address);
			if (!target) return setError(tr`这不是有效的地址。`);
			void connect({ ...target, code: target.code ?? code.trim() });
		} catch (err) {
			setError((err as Error).message);
		}
	};
	return (
		<KeyboardAvoidingView style={{ flex: 1, backgroundColor: theme.bg }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
			<ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, gap: 20, paddingTop: first ? insets.top + 40 : 20, paddingBottom: insets.bottom + 24 }}>
				<View style={{ gap: 8 }}>
					<T size={26} weight="700" accessibilityRole="header">{first ? tr`连接你的电脑` : tr`再连一台`}</T>
					<T tone="muted">{tr`在电脑上打开 TNA 的「设置 → 手机与设备」，或在终端运行 tna device pair，就会出现二维码。`}</T>
				</View>
				{busy ? <View style={{ height: 160, alignItems: "center", justifyContent: "center", gap: 12 }}><ActivityIndicator /><T tone="muted">{tr`正在连接…`}</T></View>
					: found ? (
						<View style={{ gap: 12 }}>
							<T weight="600">{tr`连接到 ${found.name ?? new URL(shown(found.urls[0]!)).hostname}？`}</T>
							<T size={14} tone="muted">{found.urls.map(shown).join("\n")}</T>
							<Button testID="pair-found" kind="primary" title={tr`连接`} onPress={() => void connect(found)} />
							<Button title={tr`取消`} onPress={() => setFound(undefined)} />
						</View>
					) : <Scanner onCode={scanned} />}
				{error ? <Notice>{error}</Notice> : null}
				{!busy && !found && (
					<View style={{ gap: 14 }}>
						<T size={15} weight="600">{tr`或手动输入`}</T>
						<Field testID="pair-address" label={tr`地址`} placeholder="192.168.1.5:8789" value={address} onChangeText={setAddress} autoCapitalize="none" autoCorrect={false} keyboardType="url" textContentType="URL" />
						<Field testID="pair-code" label={tr`配对码`} placeholder="ABCDE-23456" value={code} onChangeText={setCode} autoCapitalize="characters" autoCorrect={false} />
						<Button testID="pair-connect" title={tr`连接`} disabled={!address.trim()} onPress={manual} />
					</View>
				)}
			</ScrollView>
		</KeyboardAvoidingView>
	);
}
