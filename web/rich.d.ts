export type RichSpan = { kind: "text" | "code" | "bold"; text: string };
export type RichBlock =
	| { kind: "p"; lines: RichSpan[][] }
	| { kind: "list"; ordered: boolean; items: { spans: RichSpan[] }[] }
	| { kind: "code"; lang: string; text: string };
export function parseSpans(text: string): RichSpan[];
export function parseRich(text: string): RichBlock[];
