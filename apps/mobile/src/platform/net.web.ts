import type { Fetch } from "../core/address.ts";

export const fetcher: Fetch = (url, init) => fetch(url, init);
export const uuid = (): string => crypto.randomUUID();
export const phone = { name: "Web preview", platform: "ios" as const };
export const onNetworkChange = (_listener: () => void): (() => void) => () => {};
