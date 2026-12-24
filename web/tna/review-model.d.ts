type Card = any;
export interface ShotPair { key: string; path?: string; title: string; viewport?: { width: number; height: number }; taskId?: string; repo?: string; before?: any; after?: any; diffRatio?: number; changed?: { x: number; y: number; w: number; h: number } }
export interface Fact { tone: "ok" | "ask" | "bad"; block: string; text: string }
export function shotPairs(card: Card): ShotPair[];
export function formatRatio(ratio: number): string;
export function slower(card: Card): any[];
export function cardFacts(card: Card): Fact[];
export function stoppers(card: Card): string[];
export function answer(card: Card, inspected: string[]): { tone: "ok" | "plain" | "bad"; text: string };
export function deepReview(card: Card): boolean;
export function reviewQueue(items: { category: string; taskId: string }[], id: string, at?: number): { total: number; at: number; prev?: string; next?: string };
export function anchorLabel(anchor: any): string;
export function quoteFate(comment: any, now: { files?: any[]; documents?: { path: string; text: string }[] }): "same" | "changed" | undefined;
export function reproSteps(repro: any, options: { accepted: boolean; patch: string }): { text: string; commands: string[] }[];
export function shellQuote(s: string): string;
export function editorLinks(path: string): [string, string][];
export function lastReturn(events: any[]): { seq: number; by: string; summary: string; comments: string[]; items: { id: string; text?: string; refuted: boolean }[] } | undefined;
export function batchBlocker(card: Card, inspected: string[]): string;
export function splitCommon(perTask: { taskId: string; files: any[] }[]): { common: any[]; rest: Map<string, any[]> };
