export interface KeyPair { pub: Uint8Array; secret: unknown }
export interface Suite {
	random(n: number): Uint8Array;
	sha256(data: Uint8Array): Promise<Uint8Array>;
	generate(): Promise<KeyPair>;
	agree(secret: unknown, pub: Uint8Array): Promise<Uint8Array>;
	hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array>;
	cipher(key: Uint8Array): Promise<{ seal(iv: Uint8Array, data: Uint8Array): Promise<Uint8Array>; open(iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> }>;
}
export interface Identity extends KeyPair { psk: Uint8Array }
export interface Address { via: "relay" | "e2e"; origin: string; key: string; path: string; base: string }
export interface Jar { header(): string; take(lines: string[]): void }
export interface TunnelInit { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal | null }
export interface TunnelResponse extends Pick<Response, "ok" | "status" | "json" | "text" | "arrayBuffer" | "blob"> {
	headers: { get(name: string): string | null; list(name: string): string[]; entries(): [string, string | string[]][] };
	body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void>; releaseLock(): void } };
}
export interface Tunnel { fetch(path: string, init?: TunnelInit): Promise<TunnelResponse>; close(reason?: string): void; readonly closed: boolean; onclose: (reason: string) => void }
export interface RequestHead { method: string; path: string; headers: Record<string, string> }
export interface ServerStream {
	onbody: (bytes: Uint8Array) => void;
	onend: () => void;
	oncancel: () => void;
	onroom: () => void;
	head(status: number, headers: Record<string, string | string[]>): void;
	write(bytes: Uint8Array): boolean;
	end(): void;
	cancel(): void;
}
export const FRAME: Record<"READY" | "REQUEST" | "BODY" | "END" | "CANCEL" | "HEAD" | "ACK", number>;
export const CHUNK: number;
export const WINDOW: number;
export class TunnelError extends Error {}
export function utf8(text: string): Uint8Array;
export function json(value: unknown): Uint8Array;
export function concat(...parts: Uint8Array[]): Uint8Array;
export function toBase64url(bytes: Uint8Array): string;
export function fromBase64url(text: string): Uint8Array;
export function webSuite(crypto?: Crypto): Suite;
export function validKey(key: string): boolean;
export function parseAddress(text: string): Address | undefined;
export function shownAddress(text: string): string;
export function keyOf(suite: Suite, psk: Uint8Array, pub: Uint8Array): Promise<string>;
export function routeOf(suite: Suite, key: string): Promise<string>;
export function openTunnel(options: { address: string; suite: Suite; WebSocket?: unknown; timeoutMs?: number }): Promise<Tunnel>;
export function createJar(saved?: Record<string, string>, onChange?: (values: Record<string, string>) => void): Jar;
export function createTunnelFetch(options: { suite: Suite; WebSocket?: unknown; jar?: Jar }): ((url: string, init?: TunnelInit) => Promise<TunnelResponse>) & { close(): void };
export function acceptTunnel(options: {
	suite: Suite; identity: Identity; send(data: Uint8Array | string): void; close(reason: string): void;
	onReady?: () => void; onRequest(head: RequestHead, stream: ServerStream): void; maxStreams?: number;
}): { receive(data: Uint8Array | string): void; closed(): void };
