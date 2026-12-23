import { createTunnelFetch } from "../../../../web/tna/tunnel.js";
import { isTunnel } from "../../../desktop/src/links.js";
import type { Fetch } from "../core/address.ts";
import { nobleSuite } from "../core/suite.ts";

// 预览也用手机上那套加密，走查时一起验到
const tunnel = createTunnelFetch({ suite: nobleSuite((n) => crypto.getRandomValues(new Uint8Array(n))) }) as unknown as Fetch;
export const fetcher: Fetch = (url, init) => (isTunnel(url.split("/", 3).join("/")) ? tunnel : fetch)(url, init);
export const uuid = (): string => crypto.randomUUID();
export const phone = { name: "Web preview", platform: "ios" as const };
export const onNetworkChange = (_listener: () => void): (() => void) => () => {};
