import { clearSharedPayloads, getSharedPayloads } from "expo-sharing";
import { useEffect } from "react";
import { AppState } from "react-native";

/** 从别的应用分享过来的文字或链接。只取原文，不替人去打开那个链接 */
export function useShared(take: (text: string) => void): void {
	useEffect(() => {
		const read = () => {
			const text = getSharedPayloads().filter((p) => p.shareType === "text" || p.shareType === "url").map((p) => p.value).join("\n").trim();
			if (!text) return;
			clearSharedPayloads();
			take(text);
		};
		read();
		const sub = AppState.addEventListener("change", (state) => { if (state === "active") read(); });
		return () => sub.remove();
	}, []);
}
