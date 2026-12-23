import type { Jar, TunnelInit, TunnelResponse } from "./tunnel.js";
export interface App { files: Record<string, string> }
type SiteFetch = (path: string, init?: TunnelInit) => Promise<TunnelResponse>;
export function linkModules(files: Record<string, string>, toUrl: (text: string, type: string) => string): (path: string) => string;
export function openApp(options: { address: string; jar: Jar; cache?: { get(): Promise<{ etag: string; app: App } | undefined>; set(value: { etag: string | null; app: App }): Promise<void> }; page?: "index" | "pair"; app?: App; before?: (fetch: SiteFetch) => Promise<void> }): Promise<void>;
