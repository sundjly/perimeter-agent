import { createNavigationContainerRef, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type { InboxItem } from "./core/types.ts";
import { inboxRoute } from "../../../web/tna/model.js";
import { formatHash, type Route } from "../../../web/tna/router.js";

export type Screens = {
	Tabs: undefined | { screen: "Inbox" | "Tasks" | "New" | "Settings" };
	/** 收件箱里的一件事，就在手机上处理 */
	Item: { server: string; item: string };
	/** 网页版的某一页 */
	Web: { server: string; to: string; title?: string };
	Pair: undefined | { link?: string };
};
export const nav = createNavigationContainerRef<Screens>();
export const hashOf = (route: { view: string; id?: string }): string => formatHash(route as Route);
export const useGo = (): NativeStackNavigationProp<Screens> => useNavigation<NativeStackNavigationProp<Screens>>();

/** 能就地答的打开原生页面，要看证据的打开网页版 */
export function openItem(server: string, item: InboxItem): void {
	if (!nav.isReady()) return;
	if (item.decision || item.quickConfirm || item.delivery) nav.navigate("Item", { server, item: item.id });
	else nav.navigate("Web", { server, to: hashOf(inboxRoute(item)), title: item.title });
}
