import { useState } from "react";
import { SectionList, TextInput, View } from "react-native";
import { formatWhen, sidebarGroups } from "../../../../web/tna/model.js";
import { tr } from "../../../../web/tna/i18n.js";
import { hashOf, useGo } from "../nav";
import { useApp } from "../store";
import { Chip, Dot, Icon, Row, T } from "../ui/kit";
import { useTheme } from "../ui/theme";
import { StatusLine } from "./Inbox";

interface Entry { id: string; title: string; project: string; status: string; at?: number; route: { view: string; id?: string } }

export function TasksScreen() {
	const theme = useTheme();
	const go = useGo();
	const { servers } = useApp();
	const [chosen, setChosen] = useState("");
	const [query, setQuery] = useState("");
	const snapshot = servers.find((s) => s.server.id === chosen) ?? servers[0];
	if (!snapshot) return null;
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const match = (t: Entry) => words.every((w) => t.title.toLowerCase().includes(w));
	const groups = sidebarGroups(snapshot.tasks, snapshot.inbox?.items ?? []) as Record<"needs" | "working" | "settled", Entry[]>;
	const sections = ([["needs", tr`需要你`], ["working", tr`进行中`], ["settled", tr`已结束`]] as const).map(([key, title]) => ({ key, title, data: groups[key].filter(match) })).filter((s) => s.data.length > 0);
	const project = (id: string) => snapshot.projects.find((p) => p.id === id)?.name ?? id;
	return (
		<SectionList
			sections={sections} keyExtractor={(t) => t.id} stickySectionHeadersEnabled={false} keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled"
			style={{ backgroundColor: theme.bg }} contentContainerStyle={{ paddingBottom: 24 }} contentInsetAdjustmentBehavior="automatic"
			ListHeaderComponent={
				<View style={{ padding: 16, gap: 12 }}>
					{servers.length > 1 && <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>{servers.map((s) => <Chip key={s.server.id} title={s.server.name} on={s === snapshot} onPress={() => setChosen(s.server.id)} />)}</View>}
					<TextInput value={query} onChangeText={setQuery} placeholder={tr`搜索任务`} accessibilityLabel={tr`搜索任务`} placeholderTextColor={theme.muted} clearButtonMode="while-editing" autoCorrect={false}
						style={{ minHeight: 44, borderRadius: 12, paddingHorizontal: 14, fontSize: 16, color: theme.text, backgroundColor: theme.sunken }} />
					<StatusLine snapshot={snapshot} />
				</View>
			}
			ListEmptyComponent={<View style={{ padding: 32 }}><T tone="muted" style={{ textAlign: "center" }}>{words.length ? tr`没有匹配的任务。` : tr`还没有任务。`}</T></View>}
			renderSectionHeader={({ section }) => <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 6 }}><T size={14} weight="600" tone="muted">{section.title}</T></View>}
			renderItem={({ item, index, section }) => (
				<View style={{ backgroundColor: theme.surface }}>
					<Row last={index === section.data.length - 1} onPress={() => go.navigate("Web", { server: snapshot.server.id, to: hashOf(item.route), title: item.title })}>
						{section.key === "needs" && <Dot color={theme.needs} />}
						<View style={{ flex: 1, gap: 2 }}>
							<T numberOfLines={2} weight="500">{item.title}</T>
							<T size={13} tone="muted">{[item.status, project(item.project), item.at && formatWhen(item.at, Date.now())].filter(Boolean).join(" · ")}</T>
						</View>
						<Icon name="next" size={14} color={theme.muted} />
					</Row>
				</View>
			)}
		/>
	);
}
