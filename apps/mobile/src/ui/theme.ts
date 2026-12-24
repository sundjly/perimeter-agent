/** 颜色与网页端缺省主题一致；「等你」的橙色全产品只有这一个。 */
import { useColorScheme } from "react-native";

const LIGHT = {
	dark: false, bg: "#f6f6f8", surface: "#ffffff", text: "#1c1c21", muted: "#54545d", line: "rgba(28,28,33,0.11)", sunken: "rgba(28,28,33,0.05)",
	accent: "#212126", onAccent: "#ffffff", needs: "#b05f2f", pass: "#0a6430", bad: "#c22a2e", focus: "#2f66d6",
	r2: "#7a4a00", r2bg: "#ffefc7", r3: "#9d0a18", r3bg: "#ffe5e7",
};
const DARK: Theme = {
	dark: true, bg: "#17171b", surface: "#232328", text: "#eeeef1", muted: "#b9b9c2", line: "rgba(238,238,241,0.13)", sunken: "rgba(238,238,241,0.07)",
	accent: "#ececf0", onAccent: "#17171b", needs: "#dd9a70", pass: "#72d796", bad: "#f0787a", focus: "#8db0ff",
	r2: "#ffd27a", r2bg: "#3b2c08", r3: "#ffa4a8", r3bg: "#431519",
};
export type Theme = typeof LIGHT;
export const useTheme = (): Theme => (useColorScheme() === "dark" ? DARK : LIGHT);
