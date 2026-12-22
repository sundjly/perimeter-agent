export interface Block { kind: string; raw: string; from: number; to: number; [more: string]: unknown }
export function parseBlocks(text: string, options?: { plain?: boolean }): Block[];
export function parseInline(text: string): { kind: "text" | "code" | "strong" | "link"; text: string; url?: string }[];
export function isMarkdown(path: string): boolean;
