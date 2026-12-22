export interface Route { view: "inbox" | "task" | "contract" | "review" | "context" | "memory" | "cockpit"; id?: string; task?: string }
export function parseHash(hash: string): Route;
export function formatHash(route: Route): string;
