export function createSseParser(onMessage: (msg: { id: string; event: string; data: string }) => void): (chunk: string) => void;
export function backoffDelay(attempt: number, random?: () => number): number;
export function connectStream(options: {
	open: (since: number, signal: AbortSignal) => Promise<Response>;
	onEvent: (event: any) => void;
	onReset: () => void;
	onStatus: (status: "live" | "retrying") => void;
	idleMs?: number;
	delay?: (attempt: number) => number;
}): { stop(): void; kick(): void };
