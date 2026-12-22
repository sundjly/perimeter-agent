export const THEMES: Record<string, string>;
export const MODES: Record<string, string>;
export interface Appearance { theme: string; mode: string; glass: boolean; lang: string; notify: boolean }
export function normalizeAppearance(raw: unknown): Appearance;
