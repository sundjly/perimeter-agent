export function connectionStatus(connected: boolean, attempts: number, text: Record<string, string>): string;
export function approvalRemaining(approval: { expiresAt: number }, now: number): { seconds: number; expired: boolean };
export function titleWithBadge(base: string, pendingCount: number): string;
export function notifySummary(action: { tool: string; command?: string; path?: string }, maxLen?: number): string;
export function canManage(role: string): boolean;
export function notifyUi(permission: string | undefined): { enabled: boolean; showButton: boolean };
export function sessionHref(origin: string, pathname: string, sessionId: string): string;
export function shortId(id: string, max?: number): string;
