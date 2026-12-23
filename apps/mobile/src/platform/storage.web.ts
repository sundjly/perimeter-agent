/** 只用来在浏览器里看界面；发布的是 iOS 与 Android。 */
import type { Storage } from "../core/types.ts";

export const storage: Storage = {
	get: async (key) => localStorage.getItem(key) ?? undefined,
	set: async (key, value) => localStorage.setItem(key, value),
	remove: async (key) => localStorage.removeItem(key),
};
export const secure = storage;
