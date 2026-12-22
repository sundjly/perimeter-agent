export interface Route { view: "inbox" | "task" | "contract" | "review" | "context" | "memory" | "cockpit" | "trace" | "observe" | "knowledge" | "integrations" | "batch" | "metrics" | "admin"; id?: string; task?: string }
export function parseHash(hash: string): Route;
export function formatHash(route: Route): string;
export const COMMANDS: string[];
export function parseCommand(hash: string): string | undefined;
