export interface UiDiffLine { kind: "add" | "del" | "context"; text: string; oldLine?: number; newLine?: number }
export interface UiDiffFile {
	path: string;
	oldPath: string;
	status: "added" | "deleted" | "renamed" | "modified";
	binary: boolean;
	hunks: { header: string; lines: UiDiffLine[] }[];
	notes: string[];
	additions: number;
	deletions: number;
	size: number;
}
export function parseUnifiedDiff(text: string): UiDiffFile[];
export function changedParts(lines: UiDiffLine[]): Map<UiDiffLine, [number, number]>;
export function groupByIntent<F extends { path: string; oldPath: string }>(
	changeGroups: { intent: string; summary: string; files: string[]; taskId?: string }[],
	files: F[],
): { intent: string; summary: string; files: F[]; missing: string[] }[];
export interface UiDiffSource { taskId?: string; repo?: string; title?: string }
export function mergeIdentical<F extends UiDiffFile & UiDiffSource & { artifactId: string }>(files: F[]): (F & { sources: UiDiffSource[]; artifactIds: string[] })[];
