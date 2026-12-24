import * as Haptics from "expo-haptics";
import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, View } from "react-native";
import { labels, tr, ts } from "../../../../web/tna/i18n.js";
import type { Connection } from "../core/connection.ts";
import type { Routed } from "../core/types.ts";
import { hashOf, useGo } from "../nav";
import { store, useApp } from "../store";
import { Button, Card, Chip, Field, Notice, T } from "../ui/kit";
import { useTheme } from "../ui/theme";

export const DRAFT = "new";
const HEAD = labels({ attached: "归到已有任务", created: "新建了任务", undone: "已撤销", chat: "没有建任务", ask: "归到哪里？" });

/** 这句话去了哪里；不对就改。刚发的和离线时存下后来才发的共用 */
function Outcome({ connection, routed, project, onChange }: { connection: Connection; routed: Routed; project: string; onChange: (routed: Routed) => void }) {
	const go = useGo();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [askProject, setAskProject] = useState(false);
	const { server, projects } = connection.snapshot();
	const { action, task } = routed;
	const follow = async (path: "undo" | "reassign", body?: { newTask?: true; taskId?: string; project?: string }) => {
		setBusy(true);
		setError("");
		try {
			onChange(await connection.follow(routed.messageId, path, body));
			setAskProject(false);
		} catch (err) {
			// 建任务要有项目；猜不出来时让人选一个
			const { code, source, message } = err as { code?: string; source?: string; message: string };
			if (body?.newTask && code === "invalid_input" && source?.includes("项目")) setAskProject(true);
			else setError(message);
		} finally {
			setBusy(false);
		}
	};
	const newTask = (id: string) => void follow("reassign", { newTask: true, ...(id ? { project: id } : {}) });
	return (
		<View style={{ gap: 10 }}>
			<T size={14} tone="muted" weight="600">{HEAD[action]}</T>
			{task && <T weight="600">{task.title}</T>}
			<T size={14} tone="muted">{ts(routed.reason)}</T>
			{error ? <Notice>{error}</Notice> : null}
			{action === "ask" && (routed.options ?? []).map((o) => <Button key={o.taskId} title={o.title} disabled={busy} onPress={() => void follow("reassign", { taskId: o.taskId })} />)}
			{(action === "ask" || action === "chat") && !askProject && <Button kind="primary" title={action === "ask" ? tr`新任务` : tr`仍然建任务`} disabled={busy} onPress={() => newTask(project)} />}
			{askProject && <><T size={14} tone="muted">{tr`建在哪个项目？`}</T>{projects.map((p) => <Button key={p.id} title={p.name} disabled={busy} onPress={() => newTask(p.id)} />)}</>}
			{task && action !== "undone" && (
				<View style={{ flexDirection: "row", gap: 10 }}>
					<Button style={{ flex: 1 }} title={tr`打开任务`} onPress={() => go.navigate("Web", { server: server.id, to: hashOf({ view: task.state === "clarifying" ? "contract" : "task", id: task.id }), title: task.title })} />
					<Button style={{ flex: 1 }} title={tr`撤销`} disabled={busy} onPress={() => void follow("undo")} />
				</View>
			)}
		</View>
	);
}

export function NewScreen({ route }: { route: { params?: { text?: string } } }) {
	const theme = useTheme();
	const { servers } = useApp();
	const [text, setText] = useState(() => store.draft(DRAFT));
	const [chosen, setChosen] = useState("");
	const [project, setProject] = useState("");
	const [kind, setKind] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [result, setResult] = useState<Routed | "queued">();
	const shared = route.params?.text;
	// 从别的应用分享进来：接在没写完的后面，不覆盖
	useEffect(() => { if (shared) setText((now) => (now.trim() ? `${now}\n${shared}` : shared)); }, [shared]);
	useEffect(() => store.setDraft(DRAFT, text), [text]);

	const snapshot = servers.find((s) => s.server.id === chosen) ?? servers[0];
	const connection = snapshot && store.connection(snapshot.server.id);
	if (!snapshot || !connection) return null;
	const act = async (work: () => Promise<void>) => {
		setBusy(true);
		setError("");
		try {
			await work();
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};
	const send = () => act(async () => {
		const routed = await connection.delegate({ text: text.trim(), ...(project ? { project } : {}), ...(kind ? { kind } : {}) });
		setText("");
		setResult(routed ?? "queued");
		void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
	});
	const routed = typeof result === "object" ? result : undefined;
	const unsent = snapshot.queue.filter((q) => !q.routed);
	const sent = snapshot.queue.filter((q) => q.routed);
	return (
		<KeyboardAvoidingView style={{ flex: 1, backgroundColor: theme.bg }} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={90}>
			<ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 16 }} contentInsetAdjustmentBehavior="automatic">
				{servers.length > 1 && <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>{servers.map((s) => <Chip key={s.server.id} title={s.server.name} on={s === snapshot} onPress={() => { setChosen(s.server.id); setProject(""); }} />)}</View>}
				<Field testID="new-text" label={tr`要委派的事`} placeholder={tr`交给它一件事…`} value={text} onChangeText={setText} multiline editable={!busy} style={{ minHeight: 120, textAlignVertical: "top" }} hint={tr`说一句就行。想用语音，点键盘上的话筒。`} />
				{snapshot.projects.length > 1 && (
					<View style={{ gap: 8 }}><T size={14} tone="muted">{tr`项目`}</T>
						<View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}><Chip title={tr`自动判断`} on={!project} onPress={() => setProject("")} />{snapshot.projects.map((p) => <Chip key={p.id} title={p.name} on={project === p.id} onPress={() => setProject(p.id)} />)}</View>
					</View>
				)}
				<View style={{ gap: 8 }}><T size={14} tone="muted">{tr`类型`}</T>
					<View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>{([["", tr`自动判断`], ["task", tr`单个任务`], ["requirement", tr`需求`]] as const).map(([value, title]) => <Chip key={value} title={title} on={kind === value} onPress={() => setKind(value)} />)}</View>
				</View>
				{error ? <Notice>{error}</Notice> : null}
				<Button testID="send" kind="primary" title={tr`交办`} busy={busy} disabled={!text.trim()} onPress={() => void send()} />

				{result === "queued" && unsent.some((q) => !q.error) && <Notice tone="muted">{tr`现在连不上，已经存在手机里。连上后自动发出。`}</Notice>}
				{routed && <Card style={{ padding: 16 }}><Outcome connection={connection} routed={routed} project={project} onChange={setResult} /></Card>}
				{sent.length > 0 && (
					<View style={{ gap: 8 }}>
						<T size={14} weight="600" tone="muted">{tr`连上后已发出`}</T>
						{sent.map((q) => (
							<Card key={q.id} style={{ padding: 16, gap: 10 }}>
								<T>{q.text}</T>
								<Outcome connection={connection} routed={q.routed!} project={q.project ?? ""} onChange={(next) => connection.settle(q.id, next)} />
								<Button kind="link" title={tr`知道了`} onPress={() => connection.unqueue(q.id)} />
							</Card>
						))}
					</View>
				)}
				{unsent.length > 0 && (
					<View style={{ gap: 8 }}>
						<T size={14} weight="600" tone="muted">{tr`等着发出去`}</T>
						{unsent.map((q) => (
							<Card key={q.id} style={{ padding: 14, gap: 6 }}>
								<T>{q.text}</T>
								{q.error ? <Notice>{q.error}</Notice> : null}
								<View style={{ flexDirection: "row", gap: 16 }}>
									<Button kind="link" title={tr`拿回来改`} onPress={() => { setText((now) => (now.trim() ? `${now}\n${q.text}` : q.text)); connection.unqueue(q.id); }} />
									<Button kind="link" title={tr`删掉`} onPress={() => connection.unqueue(q.id)} />
								</View>
							</Card>
						))}
					</View>
				)}
			</ScrollView>
		</KeyboardAvoidingView>
	);
}
