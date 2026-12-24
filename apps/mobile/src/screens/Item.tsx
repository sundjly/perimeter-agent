import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { decisionTiming, inboxRoute } from "../../../../web/tna/model.js";
import { labels, tr, ts } from "../../../../web/tna/i18n.js";
import { findItem } from "../core/store.ts";
import type { InboxItem } from "../core/types.ts";
import { hashOf, type Screens } from "../nav";
import { store, useServer } from "../store";
import { Button, Card, Field, Notice, Risk, T } from "../ui/kit";
import { useTheme } from "../ui/theme";
import { useMinute } from "./Inbox";

const DELIVERY = labels({ conflict: "远端内容有冲突", failed: "分支还没推上去", manual: "无法确认有没有推上去，请到远端看一下" });

export function ItemScreen({ route, navigation }: NativeStackScreenProps<Screens, "Item">) {
	useMinute();
	const theme = useTheme();
	const insets = useSafeAreaInsets();
	const { server, item: id } = route.params;
	const snapshot = useServer(server);
	const connection = store.connection(server);
	const live = findItem(snapshot, id);
	// 提交后它会从收件箱里消失，画面不能跟着空掉
	const last = useRef<InboxItem | undefined>(live);
	if (live) last.current = live;
	const item = live ?? last.current;
	const draftKey = `note:${server}:${id}`;
	const [note, setNote] = useState(() => store.draft(draftKey));
	const [picked, setPicked] = useState<number>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [done, setDone] = useState("");
	useEffect(() => store.setDraft(draftKey, done ? "" : note), [note, done]);

	if (!item || !snapshot || !connection) return <View style={{ flex: 1, padding: 24, backgroundColor: theme.bg }}><T tone="muted">{tr`这件事已经处理完了。`}</T></View>;

	const act = async (work: () => Promise<string | undefined>) => {
		setBusy(true);
		setError("");
		try {
			const text = await work();
			if (text === undefined) return;
			setDone(text);
			void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
		} catch (err) {
			setError((err as Error).message);
			void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
			void connection.refresh();
		} finally {
			setBusy(false);
		}
	};
	const { decision, quickConfirm, delivery } = item;
	const project = snapshot.projects.find((p) => p.id === item.project)?.name ?? item.project;
	const openWeb = () => navigation.navigate("Web", { server, to: hashOf(inboxRoute(item)), title: item.title });

	return (
		<KeyboardAvoidingView style={{ flex: 1, backgroundColor: theme.bg }} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={insets.top + 44}>
			<ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: insets.bottom + 24 }}>
				<View style={{ gap: 6 }}>
					<View style={{ flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" }}><T size={14} tone="muted">{project}</T>{item.risk && <Risk level={item.risk} />}</View>
					<T size={20} weight="600">{ts(item.ask)}</T>
					<T tone="muted">{item.title}</T>
				</View>

				{done ? <View style={{ gap: 12 }}><Notice tone="pass">{done}</Notice><Button title={tr`回到收件箱`} kind="primary" onPress={() => navigation.goBack()} /></View>
					: !live ? <Notice tone="muted">{tr`这件事已经处理完了。`}</Notice> : (
						<>
							{decision && (
								<>
									<View accessibilityRole="radiogroup" style={{ gap: 10 }}>
										{decision.options.map((option, i) => {
											const on = picked === i;
											return (
												<Pressable key={i} testID={`option-${i}`} accessibilityRole="radio" accessibilityState={{ checked: on }} disabled={busy}
													onPress={() => { setPicked(i); void Haptics.selectionAsync().catch(() => {}); }}
													style={{ borderRadius: 14, padding: 14, gap: 4, backgroundColor: theme.surface, borderWidth: on ? 2 : StyleSheet.hairlineWidth, margin: on ? 0 : 2 - StyleSheet.hairlineWidth, borderColor: on ? theme.accent : theme.line }}>
													<T weight="600">{ts(option.label)}{i === decision.recommended ? <T size={13} tone="needs" weight="600">{`  ${tr`推荐`}`}</T> : null}</T>
													<T size={14} tone="muted">{ts(option.consequence)}</T>
												</Pressable>
											);
										})}
									</View>
									<Field label={tr`附一句备注（可选）`} value={note} onChangeText={setNote} maxLength={1000} multiline editable={!busy} />
									{error ? <Notice>{error}</Notice> : null}
									<Button testID="decide" kind="primary" busy={busy} disabled={picked === undefined} title={picked === undefined ? tr`先选一项` : tr`就这么定：${ts(decision.options[picked]!.label)}`}
										onPress={() => void act(async () => { await connection.decide(item, picked!, note); return tr`已决定：${ts(decision.options[picked!]!.label)}`; })} />
									<T size={13} tone="muted">{decisionTiming(decision, Date.now())}</T>
								</>
							)}
							{quickConfirm && (
								<>
									<T tone="muted">{tr`按模板「${quickConfirm.template}」起草，${quickConfirm.criteria.length} 条验收标准`}</T>
									<Card style={{ padding: 14, gap: 8 }}>{quickConfirm.criteria.map((c, i) => <T key={i}>{`${i + 1}. ${ts(c)}`}</T>)}</Card>
									{quickConfirm.constraints.length > 0 && <T size={14} tone="muted">{tr`约束：${quickConfirm.constraints.join(tr`；`)}`}</T>}
									{error ? <Notice>{error}</Notice> : null}
									<Button testID="confirm" kind="primary" busy={busy} title={tr`确认并开始`} onPress={() => void act(async () => { await connection.confirm(item); return tr`契约已确认，开始执行。`; })} />
								</>
							)}
							{delivery && (
								<>
									<T>{DELIVERY[delivery.status]}</T>
									<Button kind="primary" busy={busy} title={tr`重试`} onPress={() => void act(async () => {
										if (!(await connection.retryDelivery(item))) return tr`还在推送，结果稍后出现在收件箱。`;
										if (findItem(connection.snapshot(), id)) throw new Error(tr`重试没有成功。`);
										return tr`已推送成功。`;
									})} />
									<Field label={tr`已经自己处理了？写一句怎么处理的`} value={note} onChangeText={setNote} maxLength={1000} multiline editable={!busy} />
									{error ? <Notice>{error}</Notice> : null}
									<Button title={tr`标记为已处理`} busy={busy} disabled={!note.trim()} onPress={() => void act(async () => { await connection.abandonDelivery(item, note.trim()); return tr`已记下，不再自动推送。`; })} />
								</>
							)}
						</>
					)}
				<Button kind="link" title={tr`看完整内容`} onPress={openWeb} />
			</ScrollView>
		</KeyboardAvoidingView>
	);
}
