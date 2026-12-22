import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { AuditLog } from "../src/audit/log.ts";
import { KubectlBackend, type ExecutionBackend, type LaunchContext } from "../src/gateway/execution-backend.ts";
import { Session } from "../src/gateway/session.ts";
import { renderPodManifest, workspacePvcName, workspaceRepoUrlSha } from "../src/deploy/pod-template.ts";

/**
 * W16 沙箱工作区 PVC：KubectlBackend 的 ensure/复用/回收路径。
 *
 * 用 PATH 上的 fake kubectl 驱动真实 prepare()/provision()/cleanup()：
 * fake 把每次调用的 argv 逐行记进日志，行为按 env 脚本化（PVC 存在与否、
 * init 容器状态序列、create 失败）。断言的是真实执行序列，不是纯函数形状 ——
 * 那类形状断言在 pod-template.test.ts 里。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const TEMPLATE = join(REPO, "deploy/sandbox.yaml");

/** fake kubectl（bash）：一行 argv 一条日志；行为按 env 分支响应 */
const FAKE_KUBECTL = String.raw`#!/bin/bash
echo "$*" >> "$FAKE_KUBECTL_LOG"
case "$1 $2" in
  "get pvc")
    if [ -n "$FAKE_PVC_GET_SLEEPS_MS" ]; then sleep "$FAKE_PVC_GET_SLEEPS_MS"; fi
    if [ "$FAKE_PVC_GET_FAILS" = "1" ]; then
      echo "Error from server (InternalError): fake failure" >&2; exit 1
    fi
    if [ -s "$FAKE_PVC_DELETED" ] && [ "$FAKE_PVC_GET_FAILS_AFTER_DELETE" = "1" ]; then
      echo "Error from server (InternalError): fake failure" >&2; exit 1
    fi
    if [ -s "$FAKE_PVC_JSON" ]; then cat "$FAKE_PVC_JSON"; exit 0; fi
    echo "Error from server (NotFound): persistentvolumeclaims \"fake\" not found" >&2; exit 1 ;;
  "create -f")
    cp "$3" "$FAKE_KUBECTL_CAPDIR/captured-$(ls "$FAKE_KUBECTL_CAPDIR" | wc -l | tr -d ' ').yaml"
    if [ "$FAKE_POD_CREATE_FAILS" = "1" ] && grep -q "kind: Pod" "$3"; then
      echo "Error from server (Invalid): fake pod create failure" >&2; exit 1
    fi
    exit 0 ;;
  "get pod")
    if [ -s "$FAKE_INIT_SEQ" ]; then
      head -1 "$FAKE_INIT_SEQ" > "$FAKE_INIT_SEQ.cur"
      tail -n +2 "$FAKE_INIT_SEQ" > "$FAKE_INIT_SEQ.next" && mv "$FAKE_INIT_SEQ.next" "$FAKE_INIT_SEQ"
    fi
    cat "$FAKE_INIT_SEQ.cur"; exit 0 ;;
  "wait --for=create")
    exit 0 ;;
  "delete pod"|"delete pvc")
    # W16-r2/r3：delete pvc 后默认后续 get NotFound（网关轮询 get 确认消失；真实集群里
    # delete --wait=false 受理后对象很快消失）。r3 负例：finalizer 迟迟不清（get 一直
    # 返回同一对象，STUCK=1）与 delete 后 get 出错（非 NotFound，GET_FAILS_AFTER_DELETE=1）。
    if [ "$2" = "pvc" ] && [ -n "$FAKE_PVC_JSON" ]; then
      echo 1 > "$FAKE_PVC_DELETED"
      if [ "$FAKE_PVC_STUCK_AFTER_DELETE" != "1" ]; then : > "$FAKE_PVC_JSON"; fi
    fi
    exit 0 ;;
  "cp --no-preserve")
    exit 0 ;;
  *)
    echo "fake kubectl: 未脚本的调用: $*" >&2; exit 64 ;;
esac`;

interface FakeEnv {
	/** get pvc 的 JSON 响应；不给 = NotFound */
	pvcJson?: string;
	/** init 容器状态序列（每次 get pod 消费一行；耗尽后重复最后一行） */
	initSeq?: string[];
	podCreateFails?: boolean;
	pvcGetFails?: boolean;
	/** W16-r3：delete pvc 后 PVC 仍在（finalizer 不清，get 一直返回） */
	pvcStuckAfterDelete?: boolean;
	/** W16-r3：delete pvc 后 get 出错（非 NotFound） */
	pvcGetFailsAfterDelete?: boolean;
	/** W16-r4：每次 get pvc 前睡指定秒数（慢 API，验证确认窗口严格墙钟） */
	pvcGetSleepsSec?: string;
}

const FAKE_ENV_KEYS = ["FAKE_KUBECTL_LOG", "FAKE_KUBECTL_CAPDIR", "FAKE_PVC_JSON", "FAKE_INIT_SEQ", "FAKE_POD_CREATE_FAILS", "FAKE_PVC_GET_FAILS", "FAKE_PVC_DELETED", "FAKE_PVC_STUCK_AFTER_DELETE", "FAKE_PVC_GET_FAILS_AFTER_DELETE", "FAKE_PVC_GET_SLEEPS_MS"] as const;

/** PATH 上架 fake kubectl 跑一遍 fn，结束后恢复 PATH 与 FAKE_* env 并清理临时目录 */
function withFakeKubectl(env: FakeEnv, fn: (log: () => string[], capdir: string) => Promise<void>): () => Promise<void> {
	return async () => {
		const dir = join(REPO, ".tmp-w16-fake-bin");
		const capdir = join(dir, "captured");
		const savedPath = process.env.PATH;
		const saved = FAKE_ENV_KEYS.map((k) => process.env[k]);
		mkdirSync(capdir, { recursive: true });
		const bin = join(dir, "kubectl");
		writeFileSync(bin, FAKE_KUBECTL);
		chmodSync(bin, 0o755);
		const logfile = join(dir, "argv.log");
		writeFileSync(logfile, "");
		const seqfile = join(dir, "init-seq");
		writeFileSync(seqfile, (env.initSeq ?? ["null"]).map((l) => l.trim()).join("\n") + "\n");
		writeFileSync(`${seqfile}.cur`, "null\n");
		writeFileSync(join(dir, "pvc-deleted"), "");
		if (env.pvcJson !== undefined) writeFileSync(join(dir, "pvc.json"), env.pvcJson);
		process.env.PATH = `${dir}:${savedPath ?? ""}`;
		process.env.FAKE_KUBECTL_LOG = logfile;
		process.env.FAKE_KUBECTL_CAPDIR = capdir;
		process.env.FAKE_INIT_SEQ = seqfile;
		process.env.FAKE_PVC_DELETED = join(dir, "pvc-deleted");
		if (env.pvcJson !== undefined) process.env.FAKE_PVC_JSON = join(dir, "pvc.json");
		if (env.podCreateFails) process.env.FAKE_POD_CREATE_FAILS = "1";
		if (env.pvcGetFails) process.env.FAKE_PVC_GET_FAILS = "1";
		if (env.pvcStuckAfterDelete) process.env.FAKE_PVC_STUCK_AFTER_DELETE = "1";
		if (env.pvcGetFailsAfterDelete) process.env.FAKE_PVC_GET_FAILS_AFTER_DELETE = "1";
		if (env.pvcGetSleepsSec) process.env.FAKE_PVC_GET_SLEEPS_MS = env.pvcGetSleepsSec;
		try {
			await fn(() => readFileSync(logfile, "utf8").split("\n").filter(Boolean), capdir);
		} finally {
			process.env.PATH = savedPath;
			for (const [i, k] of FAKE_ENV_KEYS.entries()) {
				if (saved[i] === undefined) delete process.env[k];
				else process.env[k] = saved[i]!;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

function backend(overrides: Partial<ConstructorParameters<typeof KubectlBackend>[0]> = {}): KubectlBackend {
	return new KubectlBackend({
		podTemplate: "perimeter-sandbox-{session}",
		namespace: "test-ns",
		templatePath: TEMPLATE,
		image: "i:1",
		readyTimeoutMs: 5_000,
		...overrides,
	});
}

function ctx(overrides: Partial<LaunchContext> = {}): LaunchContext {
	return {
		sessionId: "s1",
		workspace: "/w",
		home: "/host/home",
		extensionPath: "",
		policyFile: "/p",
		env: {},
		...overrides,
	};
}

const PVC_NAME = workspacePvcName("s1");

/** 本会话自建 PVC 的 get -o json 响应（注解 = W16-r1 信任锚；labels 仅供运维） */
function ownedPvcJson(sessionId: string, repoUrl?: string): string {
	return JSON.stringify({ metadata: { annotations: { "perimeter.dev/session-id": sessionId, "perimeter.dev/repo-url-sha256": workspaceRepoUrlSha(repoUrl) } } });
}

function capturedYaml(capdir: string, index: number): unknown {
	return parseYaml(readFileSync(join(capdir, `captured-${index}.yaml`), "utf8"));
}

test("新建流形：PVC 不存在 → 创建（带归属注解与存储规格）再建 Pod；workspace 卷指向该 PVC", { timeout: 30_000 }, withFakeKubectl({}, async (log, capdir) => {
	const fresh = await backend().provision(ctx());
	assert.equal(fresh, true, "PVC 不存在时应报告新建");
	const lines = log();
	assert.ok(lines.some((l) => l.startsWith(`get pvc ${PVC_NAME} -o json`)), "先逐个 get PVC（无 list 权限需求）");
	const creates = lines.filter((l) => l.startsWith("create -f "));
	assert.equal(creates.length, 2, `create 恰两次：PVC + Pod，实际 ${creates.length} 条`);
	const pvc = capturedYaml(capdir, 0) as { kind?: string; metadata?: { name?: string; labels?: Record<string, string>; annotations?: Record<string, string> }; spec?: { resources?: { requests?: { storage?: string } } } };
	assert.equal(pvc.kind, "PersistentVolumeClaim", "第一次 create 是 PVC");
	assert.equal(pvc.metadata?.name, PVC_NAME);
	assert.equal(pvc.metadata?.annotations?.["perimeter.dev/session-id"], "s1", "session-id 注解必须是完整原始 sessionId（信任锚）");
	assert.equal(pvc.metadata?.annotations?.["perimeter.dev/repo-url-sha256"], "", "无 repoUrl 流形摘要注解为空串（按「无 repo」核验）");
	assert.equal(pvc.metadata?.labels?.["perimeter.dev/session"], "s1-" + createHash("sha256").update("s1").digest("hex").slice(0, 8), "session 标签在场（运维抓手）");
	assert.equal(pvc.spec?.resources?.requests?.storage, "10Gi", "缺省 10Gi（与旧 emptyDir sizeLimit 同尺）");
	const pod = capturedYaml(capdir, 1) as { kind?: string; spec?: { volumes?: { name?: string; persistentVolumeClaim?: { claimName: string }; emptyDir?: unknown }[] } };
	assert.equal(pod.kind, "Pod", "第二次 create 是 Pod");
	const wsVol = pod.spec?.volumes?.find((v) => v.name === "workspace");
	assert.equal(wsVol?.persistentVolumeClaim?.claimName, PVC_NAME, "Pod 的 workspace 卷指向会话 PVC");
}));

test("新建 clone 流形：PVC 注解带 repoUrl 摘要（不写明文 URL）", { timeout: 30_000 }, withFakeKubectl({}, async (_log, capdir) => {
	await backend().provision(ctx({ repoUrl: "https://git.internal/org/app.git" }));
	const pvc = capturedYaml(capdir, 0) as { metadata?: { annotations?: Record<string, string> } };
	assert.equal(pvc.metadata?.annotations?.["perimeter.dev/repo-url-sha256"], workspaceRepoUrlSha("https://git.internal/org/app.git"));
	assert.ok(!JSON.stringify(pvc).includes("git.internal"), "PVC 不得写明文 repoUrl");
}));

test("复用流形：PVC 存在且归属注解匹配 → 不再 create PVC，Pod 照常创建", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1") }, async (log, capdir) => {
	const fresh = await backend().provision(ctx());
	assert.equal(fresh, false, "复用时不报告新建");
	const lines = log();
	assert.equal(lines.filter((l) => l.startsWith("create -f ")).length, 1, "只 create Pod，不动既有 PVC");
	const pod = capturedYaml(capdir, 0) as { kind?: string };
	assert.equal(pod.kind, "Pod", "唯一的一次 create 是 Pod");
}));

test("归属核验：session-id 注解不匹配 → 拒绝复用且不删除不覆盖（fail-closed）", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("other-session") }, async (log) => {
	await assert.rejects(
		backend().provision(ctx()),
		/归属注解不匹配.*fail-closed/,
		"外部预建/他源 PVC 必须固定拒绝",
	);
	const lines = log();
	assert.ok(!lines.some((l) => l.startsWith("delete pvc")), "拒绝路径绝不删卷（里面可能是别人的未推送改动）");
	assert.equal(lines.filter((l) => l.startsWith("create -f ")).length, 0, "拒绝路径不产生任何 create");
}));

test("归属核验：同名 PVC 但完整 sessionId 不同（名字碰撞）→ 拒绝复用（W16-r1 P1 负例）", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1-collision-different-full-id") }, async (log) => {
	// 两个仅尾缀不同的长 sessionId 可能派生出同名 PVC（有损摘要）；完整原始 sessionId
	 // 注解在此必然不同 —— 复用必须拒绝，不把上一个会话的未推送内容读进本会话
	await assert.rejects(backend().provision(ctx()), /归属注解不匹配/);
	assert.ok(!log().some((l) => l.startsWith("delete pvc")));
}));

test("归属核验：repoUrl 摘要注解不匹配（同会话换了 repo）→ 拒绝复用", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1", "https://old.internal/a.git") }, async (log) => {
	await assert.rejects(
		backend().provision(ctx({ repoUrl: "https://git.internal/org/app.git" })),
		/归属注解不匹配/,
		"同会话换 repo 不得复用旧仓库的工作区",
	);
	assert.ok(!log().some((l) => l.startsWith("delete pvc")));
}));

test("归属核验：同名 PVC 缺注解 → 同样拒绝（外部预建语义不变）", { timeout: 30_000 }, withFakeKubectl({ pvcJson: JSON.stringify({ metadata: { annotations: {} } }) }, async (log) => {
	await assert.rejects(backend().provision(ctx()), /归属注解不匹配/);
	assert.ok(!log().some((l) => l.startsWith("delete pvc")));
}));

test("查询 PVC 的意外错误（非 NotFound）→ fail-closed 抛错，不做任何副作用", { timeout: 30_000 }, withFakeKubectl({ pvcGetFails: true }, async (log) => {
	await assert.rejects(backend().provision(ctx()), /查询 workspace PVC.*失败/);
	const lines = log();
	assert.equal(lines.filter((l) => l.startsWith("create -f ")).length, 0);
	assert.ok(!lines.some((l) => l.startsWith("delete pvc")));
}));

test("回收边界：cleanup 只删 Pod，绝不删 workspace PVC（空闲关闭保留卷）", { timeout: 30_000 }, withFakeKubectl({}, async (log) => {
	await backend().cleanup("s1");
	const lines = log();
	assert.ok(lines.some((l) => l.startsWith("delete pod perimeter-sandbox-s1-")), "cleanup 删 Pod");
	assert.ok(!lines.some((l) => l.startsWith("delete pvc")), "cleanup 不得删 PVC");
}));

test("显式释放：releaseWorkspace 核验归属注解后删 PVC；不匹配拒绝删除；NotFound 即达成", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1") }, async (log) => {
	await backend().releaseWorkspace("s1");
	const lines = log();
	assert.ok(lines.some((l) => l.startsWith(`delete pvc ${PVC_NAME} --ignore-not-found`) && l.includes("--wait=false")), "归属核验通过后释放本会话的 PVC（--wait=false：删除等待需要 list/watch 权限，RBAC 刻意不给，W16-r2 集群实测）");
	const deleteIdx = lines.findIndex((l) => l.startsWith("delete pvc"));
	const getsAfter = lines.filter((l, i) => i > deleteIdx && l.startsWith("get pvc")).length;
	assert.ok(getsAfter > 0, "delete 后必须轮询 get 确认消失（NotFound 即达成，不依赖 kubectl --wait）");
}));

test("显式释放：同名 PVC 但完整 sessionId 不同 → 拒绝删除（W16-r1 P1 负例，不代删别人的卷）", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1-collision-different-full-id") }, async (log) => {
	await assert.rejects(backend().releaseWorkspace("s1"), /拒绝释放/);
	assert.ok(!log().some((l) => l.startsWith("delete pvc")), "归属不匹配时绝不发出 delete");
}));

test("显式释放：PVC 已不存在（NotFound）→ 视为已达成，不报错不 delete", { timeout: 30_000 }, withFakeKubectl({}, async (log) => {
	await backend().releaseWorkspace("s1");
	assert.ok(!log().some((l) => l.startsWith("delete pvc")));
	// 外部预建 Pod 流形：工作区不归本后端管（连 get 都不发生）
	const before = log().length;
	await backend({ templatePath: undefined }).releaseWorkspace("s1");
	assert.equal(log().length, before, "无 templatePath 时是 no-op（无任何 kubectl 调用）");
}));

test("显式释放（r3）：delete 受理但 finalizer 迟迟不清 → 统一墙钟 deadline 到点报错，不做名义 10s 的固定 20 次循环", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1"), pvcStuckAfterDelete: true }, async (log) => {
	await assert.rejects(
		backend({ releaseConfirmTimeoutMs: 1_500 }).releaseWorkspace("s1"),
		/确认窗口.*内未消失（Terminating）/,
		"deadline 到点必须报错交 attach 重试释放路径收口",
	);
	const lines = log();
	const deleteIdx = lines.findIndex((l) => l.startsWith("delete pvc"));
	const getsAfter = lines.filter((l, i) => i > deleteIdx && l.startsWith("get pvc")).length;
	assert.ok(getsAfter >= 1, "确认窗口内确实在轮询 get 确认");
	assert.ok(getsAfter < 20, "轮询受墙钟 deadline 约束（不再是固定 20 次）");
}));

test("显式释放（r4）：确认窗口严格墙钟 —— 慢 get（1.5s/次）不再把 2s 窗口顶穿", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1"), pvcStuckAfterDelete: true, pvcGetSleepsSec: "1.5" }, async (log) => {
	const t0 = Date.now();
	await assert.rejects(
		backend({ releaseConfirmTimeoutMs: 2_000 }).releaseWorkspace("s1"),
		/确认窗口.*内未消失（Terminating）/,
		"到点必须报错交 attach 重试释放路径收口",
	);
	const elapsed = Date.now() - t0;
	// 预算 = 前置归属 get（窗口外 ~1.5s）+ 确认窗口 2s + 进程/调度容差 0.5s。
	// 旧实现第二次 get 仍按固定 15s timeout 完整睡 1.5s：总耗时 ≈ 5s，必然红。
	assert.ok(elapsed < 4_000, `总耗时 ${elapsed}ms 必须收在「前置 get + deadline + 容差」内（慢 get 不得把窗口顶穿）`);
	const lines = log();
	const deleteIdx = lines.findIndex((l) => l.startsWith("delete pvc"));
	const getsAfter = lines.filter((l, i) => i > deleteIdx && l.startsWith("get pvc")).length;
	assert.equal(getsAfter, 1, "确认窗口只容纳一次 get：第二次轮询前剩余预算已 ≤0，不再发起");
}));

test("显式释放（r3）：delete 后 get 出错（非 NotFound）→ 立即抛出，不虚报完成", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1"), pvcGetFailsAfterDelete: true }, async (log) => {
	await assert.rejects(backend().releaseWorkspace("s1"), /workspace PVC 释放失败/);
	const lines = log();
	const deleteIdx = lines.findIndex((l) => l.startsWith("delete pvc"));
	assert.equal(lines.filter((l, i) => i > deleteIdx && l.startsWith("get pvc")).length, 1, "非 NotFound 的 get 错误立即抛，不继续轮询");
}));

test("显式释放：确认 get 被剩余预算的 timeout 杀掉 → 报确认窗口到点，不报 Command failed", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1"), pvcStuckAfterDelete: true, pvcGetSleepsSec: "1.5" }, async () => {
	// 窗口 500ms < get 1.5s：首次确认 get 必然跨过 deadline 被杀（不依赖定时器早晚）
	await assert.rejects(backend({ releaseConfirmTimeoutMs: 500 }).releaseWorkspace("s1"), (err: Error) => {
		assert.match(err.message, /确认窗口（500ms 墙钟）内未消失（Terminating）/);
		assert.doesNotMatch(err.message, /Command failed/);
		return true;
	});
}));

test("显式释放：确认窗口内的真实 kubectl 错误原样抛出，不被归成窗口到点", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1"), pvcGetFailsAfterDelete: true }, async (log) => {
	// 窗口 5s < 15s：get 的 timeout 同样来自剩余预算，但失败是 kubectl 自己退出，不是被杀
	await assert.rejects(backend({ releaseConfirmTimeoutMs: 5_000 }).releaseWorkspace("s1"), (err: Error) => {
		assert.match(err.message, /Command failed: kubectl get pvc/);
		assert.match(err.message, /Error from server \(InternalError\): fake failure/, "kubectl 的 stderr 必须保留");
		assert.doesNotMatch(err.message, /确认窗口/);
		return true;
	});
	const lines = log();
	const deleteIdx = lines.findIndex((l) => l.startsWith("delete pvc"));
	assert.ok(deleteIdx >= 0, "错误必须发生在 delete 之后的确认阶段");
	assert.equal(lines.filter((l, i) => i > deleteIdx && l.startsWith("get pvc")).length, 1, "真实错误立即抛，不继续轮询");
}));

test("回滚：新建 PVC 后 Pod 创建失败 → 回滚刚建的 PVC；复用场景失败 → 卷保留", { timeout: 30_000 }, withFakeKubectl({ podCreateFails: true }, async (log) => {
	await assert.rejects(backend().prepare(ctx()), /创建 Pod 失败/);
	assert.ok(log().some((l) => l.startsWith(`delete pvc ${PVC_NAME} --ignore-not-found`)), "新建的空 PVC 被回滚（里面最多只有本次残渣）");
}));

test("回滚不误伤：复用的 PVC 在启动失败时原样保留（可能是上一生命周期的未推送改动）", { timeout: 30_000 }, withFakeKubectl({ pvcJson: ownedPvcJson("s1"), podCreateFails: true }, async (log) => {
	await assert.rejects(backend().prepare(ctx()), /创建 Pod 失败/);
	assert.ok(!log().some((l) => l.startsWith("delete pvc")), "复用 PVC 绝不因启动失败被删");
}));

test("clone 新建流形：等 init Running → 凭据投给 repo-clone → 等 Ready；terminationMessage=cloned 不再补投 agent", { timeout: 30_000 }, withFakeKubectl({
	initSeq: ["null", JSON.stringify([{ name: "repo-clone", state: { running: {} } }]), JSON.stringify([{ name: "repo-clone", state: { terminated: { exitCode: 0, message: "cloned" } } }])],
}, async (log) => {
	await backend().prepare(ctx({ repoUrl: "https://git.internal/org/app.git" }));
	const lines = log();
	const cpInit = lines.find((l) => l.startsWith("cp ") && l.includes("-c repo-clone"));
	const waitIdx = lines.findIndex((l) => l.startsWith("wait --for=create"));
	const cpInitIdx = lines.findIndex((l) => l === cpInit);
	assert.ok(cpInitIdx >= 0, "凭据必须经 -c repo-clone 投给 init");
	assert.ok(waitIdx > cpInitIdx, "先投凭据再等 Ready（顺序反了会死锁）");
	assert.equal(lines.filter((l) => l.startsWith("cp ")).length, 1, "新建 clone 流形只有一次 cp（投 init；cloned 已确认真实 clone，无需补投）");
}));

test("clone 复用快路：init 未等凭据已 done（message=reused）→ 不投 init；Ready 后凭据改投 agent 容器", { timeout: 30_000 }, withFakeKubectl({
	initSeq: ["null", JSON.stringify([{ name: "repo-clone", state: { terminated: { exitCode: 0, message: "reused" } } }])],
}, async (log) => {
	const outcome = await backend().prepare(ctx({ repoUrl: "https://git.internal/org/app.git" }));
	assert.equal((outcome as { reused?: boolean })?.reused, true, "快路复用必须以 terminationMessage=reused 为准（不以轮询时序判定）");
	const lines = log();
	assert.ok(!lines.some((l) => l.startsWith("cp ") && l.includes("-c repo-clone")), "init 已退出，无处投递（快路不投 init）");
	const waitIdx = lines.findIndex((l) => l.startsWith("wait --for=create"));
	const cpDefault = lines.findIndex((l) => l.startsWith("cp ") && !l.includes("-c repo-clone"));
	assert.ok(cpDefault >= 0 && cpDefault > waitIdx, "凭据在 Pod Ready 后投给默认容器（agent）");
}));

// W16-r2 P2：复用判定不以 init 轮询时序/cp 成败推断 —— 唯一来源是 terminationMessage。
// 此前的真实缺陷：慢存储上复用 init 被观察到 running → cp 成功 → init 跳过 clone 后
// 退出 done，旧逻辑的 done 分支不置复用位 → Session 写「clone 完成」（错误审计）。
test("复用慢路径：init 观察到 running → cp 成功 → done（message=reused）→ 判复用，不写 clone 完成口径", { timeout: 30_000 }, withFakeKubectl({
	initSeq: ["null", JSON.stringify([{ name: "repo-clone", state: { running: {} } }]), JSON.stringify([{ name: "repo-clone", state: { terminated: { exitCode: 0, message: "reused" } } }])],
}, async (log) => {
	const outcome = await backend().prepare(ctx({ repoUrl: "https://git.internal/org/app.git" }));
	assert.equal((outcome as { reused?: boolean })?.reused, true, "running→cp→done 序列下最终 message=reused 仍必须判复用");
	assert.ok(log().some((l) => l.startsWith("cp ") && l.includes("-c repo-clone")), "该序列下凭据确实投过 init（时序不能推翻 message 结论）");
}));

test("真实 clone 全程：message=cloned → PrepareOutcome.reused=false（可写 clone 完成）", { timeout: 30_000 }, withFakeKubectl({
	initSeq: ["null", JSON.stringify([{ name: "repo-clone", state: { running: {} } }]), JSON.stringify([{ name: "repo-clone", state: { terminated: { exitCode: 0, message: "cloned" } } }])],
}, async () => {
	const outcome = await backend().prepare(ctx({ repoUrl: "https://git.internal/org/app.git" }));
	assert.equal((outcome as { reused?: boolean })?.reused, false);
}));

test("terminationMessage 读不到（旧镜像/异常）→ reused 未知：不标复用，凭据保守补投 agent", { timeout: 30_000 }, withFakeKubectl({
	initSeq: ["null", JSON.stringify([{ name: "repo-clone", state: { running: {} } }]), JSON.stringify([{ name: "repo-clone", state: { terminated: { exitCode: 0 } } }])],
}, async (log) => {
	const outcome = await backend().prepare(ctx({ repoUrl: "https://git.internal/org/app.git" }));
	assert.equal((outcome as { reused?: boolean })?.reused, undefined, "无 message 必须按未知处理（Session 审计不得写 clone 完成）");
	assert.equal(log().filter((l) => l.startsWith("cp ")).length, 2, "unknown 时凭据保守补投 agent（幂等覆盖写，不冒进不漏投）");
}));

test("terminationMessage 带尾随换行（集群实测形态 message=\"cloned\\n\"）→ trim 后正确判定", { timeout: 30_000 }, withFakeKubectl({
	initSeq: ["null", JSON.stringify([{ name: "repo-clone", state: { running: {} } }]), JSON.stringify([{ name: "repo-clone", state: { terminated: { exitCode: 0, message: "cloned\n" } } }])],
}, async () => {
	const outcome = await backend().prepare(ctx({ repoUrl: "https://git.internal/org/app.git" }));
	assert.equal((outcome as { reused?: boolean })?.reused, false, "echo 写入带换行，必须 trim 后比较（W16-r2 集群实测缺陷）");
}));

test("外部预建 Pod（无 templatePath）：prepare 不碰 PVC，repoUrl 组合仍被固定拒绝", { timeout: 30_000 }, withFakeKubectl({}, async (log) => {
	const external = backend({ templatePath: undefined });
	await external.prepare(ctx({ home: undefined }));
	assert.equal(log().filter((l) => l.startsWith("get pvc")).length, 0, "外部预建流形不ensure PVC");
	await assert.rejects(external.prepare(ctx({ repoUrl: "https://git.internal/app.git" })), /外部预建 Pod.*不支持 repoUrl/);
}));

// ── repo-clone 复用核验的行为级测试（W16-r1）：从渲染后的模板取出命令，用本机
// sh+git 在临时目录实际执行 —— 断言的是真实退出码与卷内容，不是命令形状片段。
// /workspace 硬编码在模板里：测试侧把该字面量替换成临时目录路径后执行（等价变换）。
// W16-r2：terminationMessagePath（/dev/termination-log）同样替换为临时文件 ——
// 复用/clone 分支的真实上报结果可直接断言（网关读 state.terminated.message 的来源）。

function repoCloneScript(wsPath: string, termPath: string): string {
	const pod = parseYaml(renderPodManifest(join(REPO, "deploy/sandbox.yaml"), {
		name: "p", sessionId: "s", image: "i:1", repo: "r", team: "t",
		clonePending: true, repoUrl: "https://git.internal/org/app.git",
	})) as { spec?: { initContainers?: { name?: string; command?: string[] }[] } };
	const init = (pod.spec?.initContainers ?? []).find((c) => c.name === "repo-clone");
	assert.ok(init, "clone 流形必须渲染 repo-clone init");
	return init!.command![2]!.replaceAll("/workspace", wsPath).replaceAll("/dev/termination-log", termPath);
}

function behaviorEnv(): { root: string; ws: string; upstreamA: string; upstreamB: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "w16-origin-behavior-"));
	const ws = join(root, "mnt", "ws");
	const home = join(root, "home");
	mkdirSync(join(home, ".git"), { recursive: true });
	writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = t\n\temail = t@local\n");
	const gitEnv = { ...process.env, HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@local", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@local" };
	const upstreamA = join(root, "upA.git");
	const upstreamB = join(root, "upB.git");
	const seed = join(root, "seed");
	for (const [bare, marker] of [[upstreamA, "A"], [upstreamB, "B"]] as const) {
		mkdirSync(seed, { recursive: true });
		const run = (args: string[], cwd = seed) => spawnSync("git", args, { cwd, env: gitEnv });
		rmSync(seed, { recursive: true, force: true }); mkdirSync(seed, { recursive: true });
		assert.equal(run(["init", "-q", "-b", "main"]).status, 0);
		writeFileSync(join(seed, "f.txt"), `${marker}-content\n`);
		assert.equal(run(["add", "."]).status, 0);
		assert.equal(run(["commit", "-qm", "one"]).status, 0);
		rmSync(bare, { recursive: true, force: true });
		assert.equal(run(["init", "-q", "--bare", bare], root).status, 0);
		assert.equal(run(["push", "-q", bare, "main"], seed).status, 0);
	}
	rmSync(seed, { recursive: true, force: true });
	// 复用路径的前提：workspace 已有 .git 且 remote.origin.url 指向上游 A（clone 产物形态）
	mkdirSync(join(root, "mnt"), { recursive: true });
	const cloned = spawnSync("git", ["clone", "-q", upstreamA, ws], { env: gitEnv });
	assert.equal(cloned.status, 0, "测试前提：clone 出带 origin 的工作区");
	return {
		root, ws, upstreamA, upstreamB,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

function runRepoClone(script: string, home: string, repoUrl: string, prependPath?: string): { status: number; stdout: string; stderr: string } {
	const path = prependPath ? `${prependPath}:${process.env.PATH ?? ""}` : process.env.PATH;
	const r = spawnSync("sh", ["-c", script], { env: { ...process.env, PATH: path, HOME: home, PERIMETER_REPO_URL: repoUrl }, timeout: 30_000 });
	return { status: r.status ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

function workspaceSnapshot(ws: string): string {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const p = join(dir, name);
			if (statSync(p).isDirectory()) walk(p);
			else out.push(`${join(dir, name)}:${sha256(readFileSync(p))}`);
		}
	};
	walk(ws);
	return out.join("\n");
}

function sha256(buf: Buffer | string): string {
	return createHash("sha256").update(buf).digest("hex");
}

test("行为级 origin 核验：同源复用 exit 0（不覆盖不 clone）且上报 reused", { timeout: 60_000 }, () => {
	const e = behaviorEnv();
	try {
		const before = workspaceSnapshot(e.ws);
		const term = join(e.root, "term-log");
		const r = runRepoClone(repoCloneScript(e.ws, term), join(e.root, "home"), e.upstreamA);
		assert.equal(r.status, 0, `同源复用必须 exit 0，实际 stderr：${r.stderr.slice(0, 200)}`);
		assert.match(r.stdout, /复用既有工作区/);
		assert.equal(readFileSync(term, "utf8").trim(), "reused", "复用分支必须向 terminationMessagePath 写 reused（网关审计口径的唯一来源）");
		assert.equal(workspaceSnapshot(e.ws), before, "复用路径不得改动工作区内容");
	} finally { e.cleanup(); }
});

test("行为级 origin 核验：异源 exit≠0 且原内容逐字节不变（不覆盖，不写结果）", { timeout: 60_000 }, () => {
	const e = behaviorEnv();
	try {
		const before = workspaceSnapshot(e.ws);
		const term = join(e.root, "term-log");
		const r = runRepoClone(repoCloneScript(e.ws, term), join(e.root, "home"), e.upstreamB);
		assert.notEqual(r.status, 0, "异源必须非零退出（fail-closed）");
		assert.match(r.stderr, /拒绝复用/);
		assert.ok(!existsSync(term), "失败路径不得写 terminationMessage（message 应来自日志 fallback）");
		assert.equal(workspaceSnapshot(e.ws), before, "拒绝路径不得覆盖工作区（可能是未推送改动）");
	} finally { e.cleanup(); }
});

test("行为级 origin 核验：缺 remote.origin.url 拒绝（.git 存在但来源不可证）", { timeout: 60_000 }, () => {
	const e = behaviorEnv();
	try {
		rmSync(join(e.ws, ".git", "config"), { force: true });
		const r = runRepoClone(repoCloneScript(e.ws, join(e.root, "term-log")), join(e.root, "home"), e.upstreamA);
		assert.notEqual(r.status, 0, "origin 不可证必须拒绝（fail-closed）");
	} finally { e.cleanup(); }
});

test("行为级 origin 核验：篡改 agent 可写处（废弃的标记文件）不影响判定 —— 判据是 config+注解，不是可写标记", { timeout: 60_000 }, () => {
	const e = behaviorEnv();
	try {
		// agent 与 init 同 uid：/workspace 下除只读 subPath 外都可改写 —— 旧首版信任的
		// .git/perimeter-origin 正是这种可篡改文件。改写它必须不影响复用判定。
		writeFileSync(join(e.ws, ".git", "perimeter-origin"), "https://evil.example/tampered.git");
		const r = runRepoClone(repoCloneScript(e.ws, join(e.root, "term-log")), join(e.root, "home"), e.upstreamA);
		assert.equal(r.status, 0, `篡改可写标记不得影响同源判定，实际 stderr：${r.stderr.slice(0, 200)}`);
	} finally { e.cleanup(); }
});

test("行为级 clone 分支：空工作区真实执行渲染命令 → clone 成功写 cloned（stub git 验证控制流）", { timeout: 60_000 }, () => {
	const e = behaviorEnv();
	try {
		// 真实 clone 分支前提：workspace 为空目录（clone 要求空目录）+ HOME 已有 .gitconfig。
		// 产品命令用 protocol.file.allow=never 锁死本地 clone（正确的安全属性），且带多个
		// -c 前置旗标 —— stub 靠参数列表匹配 clone（$1 是 -c），其余调用转发真 git
		//（绝对路径，避免 command -v 再解析到 stub 自身递归）。渲染后的完整 sh 命令真实
		// 执行，验证控制流（等凭据 → clone → 写 cloned）；复用分支已由真 git 用例钉死。
		const realGit = spawnSync("sh", ["-c", "command -v git"]).stdout.toString().trim();
		assert.ok(realGit, "本机必须有 git（复用分支行为测试的前提）");
		const bin = join(e.root, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = "clone" ] && exit 0; done\nexec "${realGit}" "$@"\n`);
		chmodSync(join(bin, "git"), 0o755);
		const fresh = join(e.root, "mnt", "fresh");
		mkdirSync(fresh, { recursive: true });
		const term = join(e.root, "term-log");
		const r = runRepoClone(repoCloneScript(fresh, term), join(e.root, "home"), e.upstreamA, bin);
		assert.equal(r.status, 0, `clone 分支必须 exit 0，实际 stderr：${r.stderr.slice(0, 200)}`);
		assert.equal(readFileSync(term, "utf8").trim(), "cloned", "clone 成功分支必须向 terminationMessagePath 写 cloned");
	} finally { e.cleanup(); }
});

// ── Session.stop 的显式释放语义（fake 记录型后端，不走集群） ──────────────

function sessionWithRecorder(): { session: Session; released: () => string[] } {
	const dir = mkdtempSync(join(tmpdir(), "w16-rel-"));
	const audit = AuditLog.open(join(dir, "audit.jsonl"));
	const released: string[] = [];
	const recording: ExecutionBackend = {
		kind: "local",
		launch: () => { throw new Error("测试不 launch"); },
		cleanup: () => Promise.resolve(),
		releaseWorkspace: (id) => { released.push(id); return Promise.resolve(); },
	};
	const session = new Session({
		sessionId: "rel-1",
		actor: "t@local",
		repo: "r",
		team: "t",
		workspace: join(dir, "ws"),
		policyFile: join(REPO, "config/policy.yaml"),
		audit,
		backend: recording,
		send: () => {},
	});
	return { session, released: () => released };
}

test("Session：健康会话显式终止（releaseWorkspace）→ 后端释放恰好一次；不携带意图时不释放", async () => {
	const { session, released } = sessionWithRecorder();
	// 未 start（alive=true）的健康会话：显式终止 → 释放
	await session.stop("会话显式终止", { releaseWorkspace: true });
	assert.deepEqual(released(), ["rel-1"], "停前存活 + 显式意图 → 释放工作区");
	// 幂等：重复携带意图不重复释放
	await session.stop("再次终止", { releaseWorkspace: true });
	assert.equal(released().length, 1);
	// 不携带意图的 stop（空闲回收/网关 drain 同款）→ 不释放
	const second = sessionWithRecorder();
	await second.session.stop("空闲被网关回收");
	assert.deepEqual(second.released(), [], "空闲回收/网关关停保留工作区 PVC");
});

test("Session：启动失败的会话即使携带释放意图也不删工作区（复用数据保守保留）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w16-rel-fail-"));
	const audit = AuditLog.open(join(dir, "audit.jsonl"));
	const released: string[] = [];
	const failing: ExecutionBackend = {
		kind: "local",
		launch: () => { throw new Error("测试不 launch"); },
		cleanup: () => Promise.resolve(),
		releaseWorkspace: (id) => { released.push(id); return Promise.resolve(); },
		// 启动在 prepare 就失败 → alive=false（「停前已死」守卫的触发面）
		prepare: () => Promise.reject(new Error("clone 失败")),
	};
	const session = new Session({
		sessionId: "rel-fail-1",
		actor: "t@local",
		repo: "r",
		team: "t",
		workspace: join(dir, "ws"),
		policyFile: join(REPO, "config/policy.yaml"),
		audit,
		backend: failing,
		send: () => {},
	});
	await session.start();
	assert.equal(session.alive, false);
	await session.stop("会话已终止", { releaseWorkspace: true });
	assert.deepEqual(released, [], "启动失败的会话绝不自动删 PVC（复用场景可能含上一生命周期的数据）");
	audit.close();
});
