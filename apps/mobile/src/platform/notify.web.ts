import type { Store } from "../core/store.ts";

export type Mode = "push" | "poll";
export interface Opened { server?: string; taskId?: string; itemId?: string }
export const markSeen = async (_store: Store): Promise<void> => {};
export const setBadge = async (_count: number): Promise<unknown> => undefined;
export const enable = async (_store: Store): Promise<Mode | undefined> => undefined;
export const currentMode = async (): Promise<Mode> => "push";
export const disable = async (_store: Store): Promise<void> => {};
export const onOpened = (_listener: (opened: Opened) => void): (() => void) => () => {};
