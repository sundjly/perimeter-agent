import { useSyncExternalStore } from "react";
import { type AppState, Store } from "./core/store.ts";
import { fetcher, phone, uuid } from "./platform/net";
import { secure, storage } from "./platform/storage";

export const store = new Store({ fetch: fetcher, uuid, storage, secure, device: phone });
export const useApp = (): AppState => useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
export const useServer = (id: string): AppState["servers"][number] | undefined => useApp().servers.find((s) => s.server.id === id);
