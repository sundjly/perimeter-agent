export type PendingCommand = { type: "prompt" | "steer"; text: string; requestId: string };
export function isQueueable(command: { type?: string } | undefined): boolean;
export function enqueue(queue: PendingCommand[], command: PendingCommand): PendingCommand[];
export function cancelPending(queue: PendingCommand[], requestId: string): PendingCommand[];
export function takeBatch(queue: PendingCommand[], max: number): PendingCommand[];
export function dropSent(queue: PendingCommand[], sent: number): PendingCommand[];
export const PENDING_FLUSH_BATCH: number;
export const PENDING_FLUSH_INTERVAL: number;
export function shouldQueue(state: { connected: boolean; synced: boolean; queueLength: number }): boolean;
export function createFlusher(deps: {
	getQueue: () => PendingCommand[];
	setQueue: (next: PendingCommand[]) => void;
	isOpen: () => boolean;
	send: (entry: PendingCommand) => void;
	schedule: (fn: () => void, ms: number) => unknown;
	cancel: (handle: unknown) => void;
	batch?: number;
	interval?: number;
}): { flush: () => void; cancel: () => void };
