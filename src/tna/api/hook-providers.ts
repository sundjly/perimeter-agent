/**
 * 各家 webhook 的官方签名与载荷格式 → 统一的 HookEvent。
 * 任务标题不随界面语言翻译，所以只用来源里的名字拼，不掺中文文案。
 * 验过签名只说明是对方发的，内容仍可能是外人写的（issue 正文、分支名）：只取需要的字段、截断、当数据用。
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { sha256 } from "../db.ts";
import type { HookEvent, Incident } from "../integrations/events.ts";
import { readPull } from "../integrations/github.ts";
import { readLinearIssue } from "../integrations/linear.ts";
import { readGitHubIssue } from "../integrations/requirement-source.ts";

export const PROVIDER_KINDS = ["github", "linear", "alertmanager", "sentry"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

const text = (v: unknown, max = 200): string => (typeof v === "string" ? v.slice(0, max) : typeof v === "number" ? String(v) : "");
/** 链接会显示成可点的，只收 http(s) */
const link = (v: unknown): { url?: string } => (typeof v === "string" && v.length <= 1000 && /^https?:\/\//i.test(v) ? { url: v } : {});
const header = (headers: IncomingHttpHeaders, name: string): string => String(headers[name] ?? "");
const lines = (...rows: [string, string][]): string => rows.filter(([, v]) => v).map(([k, v]) => `${k}：${v}`).join("\n");

function equal(given: string, expected: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyProvider(kind: ProviderKind, secret: string, headers: IncomingHttpHeaders, raw: Buffer): boolean {
	const hmac = () => createHmac("sha256", secret).update(raw).digest("hex");
	switch (kind) {
		case "github": return equal(header(headers, "x-hub-signature-256"), `sha256=${hmac()}`);
		case "linear": return equal(header(headers, "linear-signature"), hmac());
		case "sentry": return equal(header(headers, "sentry-hook-signature"), hmac());
		// Alertmanager 不签名，只能带一个固定的 bearer
		case "alertmanager": return equal(header(headers, "authorization"), `Bearer ${secret}`);
	}
}

const DELIVERY = /^[A-Za-z0-9_:-]{1,128}$/;

export function readProvider(kind: ProviderKind, headers: IncomingHttpHeaders, raw: Buffer, body: any, now: number): { deliveryId: string; events: HookEvent[] } {
	// 投递 id 不在签名之内，换个 id 重放同一份内容仍会进来；后面的处理都按内容判断新旧，重放不会多建任务
	const given = header(headers, { github: "x-github-delivery", linear: "linear-delivery", sentry: "request-id", alertmanager: "x-none" }[kind]);
	const deliveryId = DELIVERY.test(given) ? given : sha256(raw.toString("latin1"));
	const events = body === null || typeof body !== "object" ? [] : {
		github: () => fromGitHub(header(headers, "x-github-event"), body), linear: () => fromLinear(body, now),
		alertmanager: () => fromAlertmanager(body), sentry: () => fromSentry(header(headers, "sentry-hook-resource"), body),
	}[kind]();
	return { deliveryId, events };
}

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

function fromGitHub(event: string, b: any): HookEvent[] {
	const repo = text(b.repository?.full_name, 140);
	if (!repo) return [];
	if (event === "issues" && b.issue && !b.issue.pull_request) {
		const { tagged: _, ...issue } = readGitHubIssue(repo, b.issue, "", b.action === "deleted" || b.action === "transferred");
		return [{ type: "issue", provider: "github", scope: repo, issue, labels: (b.issue.labels ?? []).slice(0, 100).map((l: any) => text(l?.name)) }];
	}
	if (event === "pull_request" && b.pull_request) {
		const { repo: _, ...pull } = readPull(repo, b.pull_request);
		return [{ type: "pull", githubRepo: repo, pull }];
	}
	if (event === "status" && b.sha) return [{ type: "checks", githubRepo: repo, sha: text(b.sha, 64) }];
	const run = event === "workflow_run" ? b.workflow_run : event === "check_suite" ? b.check_suite : undefined;
	if (!run || b.action !== "completed") return [];
	const sha = text(run.head_sha, 64);
	const checks: HookEvent[] = [{ type: "checks", githubRepo: repo, sha }];
	const branch = text(run.head_branch, 255);
	// GitHub Actions 的失败两种事件都会发，只认 workflow_run
	if (event === "check_suite" && run.app?.slug === "github-actions") return checks;
	// 外部 fork 的流水线谁都能触发；tna/ 分支的结果显示在它自己的 PR 上，再建任务会没完没了
	if (!branch || branch.startsWith("tna/") || (run.head_repository?.full_name && run.head_repository.full_name !== repo)) return checks;
	const name = text(event === "workflow_run" ? run.name : run.app?.name) || "CI";
	const id = Number(run.id);
	const url = link(run.html_url).url ?? (sha ? `${text(b.repository.html_url, 300)}/commit/${sha}` : undefined);
	const failed = FAILED.has(run.conclusion);
	if (!failed && run.conclusion !== "success") return checks;
	return [...checks, {
		type: "incident", provider: "github", kind: "ci", key: `ci:${repo}:${event === "workflow_run" ? run.workflow_id : run.app?.slug}:${branch}`, occurrence: `${event}:${id}:${text(run.run_attempt ?? 1)}`,
		status: failed ? "open" : "resolved", label: `${repo} · ${name}`, title: `CI: ${name} (${branch})`,
		body: lines(["仓库", repo], ["流水线", name], ["分支", branch], ["提交", sha], ["结果", text(run.conclusion)], ["提交说明", text(run.head_commit?.message, 500)]),
		...link(url), ...(Number.isSafeInteger(id) ? { ci: { repo, ...(event === "workflow_run" ? { run: id } : { suite: id }) } } : {}),
	}];
}

/** Linear 建议拒收一分钟以前的，防重放；放宽一点容忍时钟差 */
const LINEAR_SKEW = 5 * 60_000;

function fromLinear(b: any, now: number): HookEvent[] {
	if (b.type !== "Issue" || !b.data || !(Math.abs(now - Number(b.webhookTimestamp)) <= LINEAR_SKEW)) return [];
	const team = text(b.data.team?.key, 32);
	const { tagged: _, ...issue } = readLinearIssue({ ...b.data, url: b.data.url ?? b.url }, "", b.action === "remove");
	return team && issue.key ? [{ type: "issue", provider: "linear", scope: team, issue, labels: (b.data.labels ?? []).slice(0, 100).map((l: any) => text(l?.name)) }] : [];
}

const MAX_ALERTS = 100;

function fromAlertmanager(b: any): HookEvent[] {
	return (Array.isArray(b.alerts) ? b.alerts : []).slice(0, MAX_ALERTS).flatMap((a: any): Incident[] => {
		const name = text(a?.labels?.alertname) || "Alert";
		// 老版本没有 fingerprint：标签组合就是它的身份
		const id = text(a?.fingerprint, 64) || sha256(JSON.stringify(Object.entries(a?.labels ?? {}).sort()));
		if (a?.status !== "firing" && a?.status !== "resolved") return [];
		const labels = Object.entries(a.labels ?? {}).slice(0, 40).map(([k, v]) => `${text(k, 80)}=${text(v)}`).join("，");
		const summary = text(a.annotations?.summary, 300);
		return [{
			type: "incident", provider: "alertmanager", kind: "alert", key: `alert:${id}`, occurrence: text(a.startsAt, 40), status: a.status === "firing" ? "open" : "resolved",
			label: name, title: `${name}${summary ? `: ${summary}` : ""}`,
			body: lines(["说明", text(a.annotations?.description, 4000)], ["标签", labels], ["开始时间", text(a.startsAt, 40)], ["处置手册", link(a.annotations?.runbook_url).url ?? ""]), ...link(a.generatorURL),
		}];
	});
}

function fromSentry(resource: string, b: any): HookEvent[] {
	const { data = {}, action } = b;
	const make = (id: unknown, occurrence: string, status: Incident["status"], title: string, body: string, url: unknown): HookEvent[] => (text(id, 64) ? [{
		type: "incident", provider: "sentry", kind: "alert", key: `sentry:${resource === "metric_alert" ? "metric" : "issue"}:${text(id, 64)}`, occurrence, status, label: title.slice(0, 80), title, body, ...link(url),
	}] : []);
	if (resource === "issue" && data.issue) {
		const i = data.issue;
		if (!["created", "unresolved", "resolved", "ignored", "archived"].includes(action)) return [];
		const body = lines(["项目", text(i.project?.slug)], ["位置", text(i.culprit, 500)], ["级别", text(i.level)], ["首次出现", text(i.firstSeen, 40)], ["次数", text(i.count)]);
		// 复发是同一个 issue 的又一次；created 与告警规则说的是同一次
		return make(i.id, action === "unresolved" ? `unresolved:${text(i.lastSeen, 40)}` : "first", action === "created" || action === "unresolved" ? "open" : "resolved", text(i.title, 300) || "Sentry issue", body, i.web_url ?? i.permalink);
	}
	if (resource === "event_alert" && data.event) {
		const e = data.event;
		return make(e.issue_id ?? /\/issues\/(\d+)/.exec(text(e.issue_url, 500))?.[1], "first", "open", text(e.title, 300) || "Sentry alert", lines(["规则", text(data.triggered_rule)], ["位置", text(e.culprit, 500)], ["环境", text(e.environment)]), e.web_url);
	}
	if (resource === "metric_alert" && data.metric_alert) {
		const m = data.metric_alert;
		return make(m.id, text(m.date_started, 40), action === "resolved" ? "resolved" : "open", text(data.description_title, 300) || text(m.title, 300) || "Sentry metric alert", text(data.description_text, 2000), data.web_url);
	}
	return [];
}
