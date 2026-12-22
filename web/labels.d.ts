export const labels: Record<string, string>;
export function pickLang(chosen: string | null, preferred: string | undefined): "zh" | "en";
export function setLang(lang: string): void;
export function fill(text: string, values: Record<string, unknown>): string;
