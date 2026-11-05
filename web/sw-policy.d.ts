export const SHELL_CACHE: string;
export const SHELL_FILES: string[];
export function isCacheableResponse(res: { status: number; redirected?: boolean; type?: string; headers?: { has(name: string): boolean; get(name: string): string | null } }): boolean;
export function routeFetch(req: { method: string; url: string; mode?: string; headers?: { get(name: string): string | null } }, origin: string): "shell-nav" | "shell-asset" | "passthrough";
