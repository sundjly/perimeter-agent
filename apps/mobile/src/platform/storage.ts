import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import type { Storage } from "../core/types.ts";

export const storage: Storage = {
	get: async (key) => (await AsyncStorage.getItem(key)) ?? undefined,
	set: (key, value) => AsyncStorage.setItem(key, value),
	remove: (key) => AsyncStorage.removeItem(key),
};

/** 只留在这台手机上：不进 iCloud 钥匙串。后台检查要在锁屏时也读得到，所以是「首次解锁后」 */
const OPTIONS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
export const secure: Storage = {
	get: async (key) => (await SecureStore.getItemAsync(key, OPTIONS)) ?? undefined,
	set: (key, value) => SecureStore.setItemAsync(key, value, OPTIONS),
	remove: (key) => SecureStore.deleteItemAsync(key, OPTIONS),
};
