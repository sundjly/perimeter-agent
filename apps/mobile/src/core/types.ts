/** 服务端的数据形状以服务端的类型为准，这里只挑手机上用到的。 */
import type { InboxItem } from "../../../../src/tna/types.ts";

export type { InboxItem };
export interface Inbox { items: InboxItem[]; digest: InboxItem[]; interruptsToday: number; interruptLimit: number; nextDigestAt?: number; quietUntil?: number }
export interface TaskSummary { id: string; title: string; project: string; state: string; ball: string; updatedAt: number; parent?: string }
export interface Project { id: string; name: string }
export interface Me { actor: string; tenantId: string; admin?: boolean }

/** 配对过的一台服务器。凭证不在这里，单独放系统钥匙串 */
export interface Server { id: string; name: string; urls: string[]; device: string }

/** 没连上时先记下的话，连上再发。id 就是幂等键：发到一半断了再发一次也只算一次 */
/** routed：已经发出去，但结果要人看一眼（归到了别的任务、要选归属、没建任务） */
export interface Queued { id: string; text: string; project?: string; kind?: string; error?: string; routed?: Routed }

export interface Routed {
	messageId: string;
	action: "attached" | "created" | "undone" | "chat" | "ask";
	reason: string;
	task?: { id: string; title: string; state: string };
	options?: { taskId: string; title: string; confidence: number; reason: string }[];
}

export interface Storage {
	get(key: string): Promise<string | undefined>;
	set(key: string, value: string): Promise<void>;
	remove(key: string): Promise<void>;
}
