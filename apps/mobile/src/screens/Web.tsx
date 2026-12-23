import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { tr } from "../../../../web/tna/i18n.js";
import type { FramePage } from "../core/frame.ts";
import type { Screens } from "../nav";
import { Frame } from "../platform/Frame";
import { store } from "../store";
import { Button, Notice } from "../ui/kit";
import { useTheme } from "../ui/theme";

/** 网页版的一页。每次打开换一个一次性的码登录，长期凭证不进网页 */
export function WebScreen({ route, navigation }: NativeStackScreenProps<Screens, "Web">) {
	const theme = useTheme();
	const insets = useSafeAreaInsets();
	const { server, to } = route.params;
	const connection = store.connection(server);
	const [page, setPage] = useState<string | FramePage>();
	const [round, setRound] = useState(0);
	const [ready, setReady] = useState(false);
	const [error, setError] = useState("");
	const signedInAt = useRef(0);
	const open = useCallback(async () => {
		setError("");
		setReady(false);
		signedInAt.current = Date.now();
		try {
			if (!connection) throw new Error(tr`这台服务器已经移除了。`);
			const next = await connection.webPage(to);
			setPage(next);
			setRound((n) => n + 1);
		} catch (err) {
			setPage(undefined);
			setError((err as Error).message);
		}
	}, [connection, to]);
	useEffect(() => {
		void open();
		// 回到收件箱时要看到刚做完的结果
		return () => void connection?.refresh();
	}, [open]);
	const heard = (text: string) => {
		let note: { type?: string; title?: string; reason?: string } | undefined;
		try {
			note = JSON.parse(text) as { type?: string; title?: string; reason?: string };
		} catch {
			return;
		}
		if (note?.type === "opened") setReady(true);
		if (note?.type === "failed") setError(`${tr`打不开这一页`}\n${note.reason ?? ""}`);
		// 在网页里走到别的任务，标题跟着变
		if (note?.type === "title" && typeof note.title === "string") navigation.setOptions({ title: note.title });
		if (note?.type === "waiting") void connection?.refresh();
		if (note?.type !== "signed-out") return;
		// 网页会话过期：再换一个。刚换过又退出说明不是过期，别来回转
		if (Date.now() - signedInAt.current > 10_000) void open();
		else setError(tr`网页没能登录，请重试。`);
	};
	return (
		<View style={{ flex: 1, backgroundColor: theme.bg, paddingBottom: insets.bottom }}>
			{page && !error ? <Frame key={round} page={page} background={theme.bg} onMessage={heard} onReady={() => setReady(true)} onError={(reason) => setError(`${tr`打不开这一页`}\n${reason}`)} /> : null}
			{!ready && !error ? <View style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center", backgroundColor: theme.bg }]}><ActivityIndicator accessibilityLabel={tr`读取中`} /></View> : null}
			{error ? <View style={{ padding: 24, gap: 16 }}><Notice>{error}</Notice><Button kind="primary" title={tr`再试一次`} onPress={() => void open()} /></View> : null}
		</View>
	);
}
