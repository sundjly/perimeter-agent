export class ApiError extends Error {
	status: number;
	code: string;
	source: string;
	constructor(status: number, code: string, message: string, source?: string);
}
export interface Api {
	get(path: string): Promise<any>;
	text(path: string): Promise<{ text: string; truncated: boolean }>;
	blob(path: string): Promise<Blob>;
	download(path: string, body?: unknown): Promise<any>;
	stream(since: number, signal: AbortSignal): Promise<Response>;
	login(credential: string, actor?: string): Promise<void>;
	write(path: string, payload?: unknown, method?: string, init?: RequestInit): Promise<any>;
}
export function createApi(options: {
	fetch: (url: string, init: any) => Promise<Response>;
	auth: () => { token?: string; actor?: string; csrfToken?: string };
	uuid: () => string;
	onUnauthenticated?: () => void;
}): Api;
