import { getRandomBytes, randomUUID } from "expo-crypto";
import * as Device from "expo-device";
import { fetch as streaming } from "expo/fetch";
import * as Network from "expo-network";
import { Platform } from "react-native";
import { createTunnelFetch } from "../../../../web/tna/tunnel.js";
import { isTunnel } from "../../../desktop/src/links.js";
import type { Fetch } from "../core/address.ts";
import { nobleSuite } from "../core/suite.ts";

const tunnel = createTunnelFetch({ suite: nobleSuite(getRandomBytes) }) as unknown as Fetch;
/** 带加密的地址走隧道；其余用流式的 fetch：系统自带的要等响应结束才给内容，读不了实时更新 */
export const fetcher: Fetch = (url, init) => (isTunnel(url.split("/", 3).join("/")) ? tunnel : streaming as unknown as Fetch)(url, init);
export const uuid = randomUUID;
export const phone = { name: (Device.deviceName ?? Device.modelName ?? "Phone").slice(0, 60), platform: Platform.OS === "android" ? "android" as const : "ios" as const };

/** 换了 Wi-Fi、开关了 VPN。系统会连着报好几次，只有真的变了才算 */
export function onNetworkChange(listener: () => void): () => void {
	let last: string | undefined;
	const sub = Network.addNetworkStateListener(({ type, isConnected }) => {
		const now = `${type}:${isConnected}`;
		if (last !== undefined && last !== now && isConnected) listener();
		last = now;
	});
	return () => sub.remove();
}
