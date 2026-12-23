export interface Target { urls: string[]; code?: string; name?: string }
export declare function privateHost(hostname: string): boolean;
export declare function parseTarget(input: string): Target | undefined;
export declare function preferred(urls: readonly string[]): string[];
export declare function pairUrl(url: string, target: { code?: string; name?: string }): string;
export declare function parseOpen(input: string): string | undefined;
export declare function createNavigation(base: string): { allow(target: string): boolean };
