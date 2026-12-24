/** 全部界面共用的几个零件。字号跟随系统设置，点击区域不小于 44。 */
import { SymbolView } from "expo-symbols";
import type { ComponentProps, ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, type TextInputProps, type TextStyle, View, type ViewStyle } from "react-native";
import { riskInfo } from "../../../../web/tna/model.js";
import { type Theme, useTheme } from "./theme";

type Tone = "text" | "muted" | "needs" | "bad" | "pass";
export function T({ children, tone = "text", size = 16, weight = "400", style, ...rest }: { children: ReactNode; tone?: Tone; size?: number; weight?: TextStyle["fontWeight"]; style?: TextStyle } & Omit<ComponentProps<typeof Text>, "style">) {
	const theme = useTheme();
	return <Text {...rest} style={[{ color: theme[tone], fontSize: size, lineHeight: Math.round(size * 1.45), fontWeight: weight }, style]}>{children}</Text>;
}

/** SF Symbols 与 Material Symbols 各用各的，看着才像本机应用 */
export const ICONS = {
	inbox: { ios: "tray", android: "inbox", web: "inbox" }, tasks: { ios: "checklist", android: "checklist", web: "checklist" }, compose: { ios: "square.and.pencil", android: "edit_square", web: "edit_square" },
	settings: { ios: "gearshape", android: "settings", web: "settings" }, next: { ios: "chevron.right", android: "chevron_right", web: "chevron_right" }, scan: { ios: "qrcode.viewfinder", android: "qr_code_scanner", web: "qr_code_scanner" },
	check: { ios: "checkmark", android: "check", web: "check" }, lock: { ios: "lock", android: "lock", web: "lock" }, computer: { ios: "desktopcomputer", android: "computer", web: "computer" }, trash: { ios: "trash", android: "delete", web: "delete" },
} as const;
export function Icon({ name, size = 22, color }: { name: keyof typeof ICONS; size?: number; color?: string }) {
	const theme = useTheme();
	return <SymbolView name={ICONS[name]} size={size} tintColor={color ?? theme.text} style={{ width: size, height: size }} />;
}

export function Button({ title, onPress, kind = "plain", busy = false, disabled = false, style, testID }: { title: string; onPress: () => void; kind?: "primary" | "plain" | "danger" | "link"; busy?: boolean; disabled?: boolean; style?: ViewStyle; testID?: string }) {
	const theme = useTheme();
	const color = kind === "primary" ? theme.onAccent : kind === "danger" ? theme.bad : kind === "link" ? theme.focus : theme.text;
	const off = busy || disabled;
	return (
		<Pressable testID={testID} accessibilityRole="button" accessibilityState={{ disabled: off, busy }} disabled={off} onPress={onPress}
			style={({ pressed }) => [styles.button, kind === "link" ? styles.link : { backgroundColor: kind === "primary" ? theme.accent : theme.surface, borderColor: kind === "primary" ? "transparent" : theme.line, borderWidth: StyleSheet.hairlineWidth }, { opacity: off ? 0.5 : pressed ? 0.75 : 1 }, style]}>
			{busy && <ActivityIndicator size="small" color={color} />}
			<Text style={{ color, fontSize: 16, fontWeight: "600", textAlign: "center", flexShrink: 1 }}>{title}</Text>
		</Pressable>
	);
}

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
	const theme = useTheme();
	return <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.line }, style]}>{children}</View>;
}

/** 列表里的一行：整行可点，长按也不会误触 */
export function Row({ children, onPress, label, last = false }: { children: ReactNode; onPress?: () => void; label?: string; last?: boolean }) {
	const theme = useTheme();
	const line: ViewStyle = { borderBottomColor: theme.line, borderBottomWidth: last ? 0 : StyleSheet.hairlineWidth };
	// 不能点的行就是普通容器：做成禁用的按钮，读屏会把里面的按钮也念成不可用
	if (!onPress) return <View style={[styles.row, line]}>{children}</View>;
	return (
		<Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => [styles.row, line, { backgroundColor: pressed ? theme.sunken : "transparent" }]}>
			{children}
		</Pressable>
	);
}

export function Field({ label, hint, ...props }: { label: string; hint?: string } & TextInputProps) {
	const theme = useTheme();
	return (
		<View style={{ gap: 6 }}>
			<T size={14} tone="muted">{label}</T>
			<TextInput accessibilityLabel={label} placeholderTextColor={theme.muted} {...props} style={[styles.input, { color: theme.text, backgroundColor: theme.surface, borderColor: theme.line }, props.style]} />
			{hint ? <T size={13} tone="muted">{hint}</T> : null}
		</View>
	);
}

export function Chip({ title, on, onPress }: { title: string; on: boolean; onPress: () => void }) {
	const theme = useTheme();
	return (
		<Pressable accessibilityRole="button" accessibilityState={{ selected: on }} onPress={onPress} hitSlop={6} style={[styles.chip, { backgroundColor: on ? theme.accent : theme.surface, borderColor: on ? "transparent" : theme.line }]}>
			<Text style={{ color: on ? theme.onAccent : theme.text, fontSize: 14, fontWeight: "500" }}>{title}</Text>
		</Pressable>
	);
}

export function Risk({ level }: { level: string }) {
	const theme: Theme = useTheme();
	const { label, tone } = riskInfo(level);
	const [color, background] = tone === "r3" ? [theme.r3, theme.r3bg] : tone === "r2" ? [theme.r2, theme.r2bg] : [theme.muted, theme.sunken];
	return <Text style={{ color, backgroundColor: background, fontSize: 12, fontWeight: "600", paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6, overflow: "hidden" }}>{label}</Text>;
}

export const Dot = ({ color, size = 8 }: { color: string; size?: number }) => <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;

/** 出了什么事、怎么办：屏幕阅读器会读出来 */
export function Notice({ children, tone = "bad" }: { children: ReactNode; tone?: Tone }) {
	return <View accessibilityLiveRegion="polite" accessibilityRole="alert"><T size={15} tone={tone}>{children}</T></View>;
}

const styles = StyleSheet.create({
	button: { minHeight: 48, paddingHorizontal: 18, paddingVertical: 11, borderRadius: 12, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
	link: { minHeight: 44, paddingHorizontal: 0 },
	card: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
	row: { minHeight: 56, paddingHorizontal: 16, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 12 },
	input: { minHeight: 48, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16 },
	chip: { minHeight: 34, paddingHorizontal: 14, justifyContent: "center", borderRadius: 17, borderWidth: StyleSheet.hairlineWidth },
});
