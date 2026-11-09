import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { KubectlBackend, initStatus } from "../src/gateway/execution-backend.ts";
import { k8sNameFragment, renderPodManifest, renderWorkspacePvcManifest, workspacePvcName } from "../src/deploy/pod-template.ts";

/**
 * 每会话 Pod 的渲染。纯函数，所以这些断言测的是真实内容而不是「没抛错」。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const TEMPLATE = join(REPO, "deploy/sandbox.yaml");

function renderRaw(overrides: Partial<Parameters<typeof renderPodManifest>[1]> = {}): string {
	return renderPodManifest(TEMPLATE, {
		name: "perimeter-abc123",
		sessionId: "abc123",
		image: "registry.internal/customer-build:v7",
		repo: "payments",
		team: "platform",
		namespace: "perimeter",
		// W16：自建 Pod 流形恒带 workspace PVC —— 与 provisionPlan 的传参同源
		workspacePvc: workspacePvcName("abc123"),
		...overrides,
	});
}

function render(overrides: Partial<Parameters<typeof renderPodManifest>[1]> = {}) {
	return parseYaml(renderRaw(overrides));
}

test("Pod 名由调用方给定 —— 两处各拼一次会建出 wait/cleanup 找不到的 Pod", () => {
	const pod = render();
	assert.equal(pod.kind, "Pod");
	assert.equal(pod.metadata.name, "perimeter-abc123");
});

test("产物里不残留任何占位符", () => {
	assert.ok(!/SESSION_ID|CUSTOMER_BUILD_IMAGE|REPO_NAME|TEAM_NAME|REPO_URL|WORKSPACE_PVC_CLAIMNAME/.test(renderRaw()));
});

test("W16：workspace 卷是会话 PVC（claimName 由会话派生），home/tmp 仍是 emptyDir", () => {
	const pod = render();
	const vols = pod.spec.volumes as { name: string; emptyDir?: unknown; persistentVolumeClaim?: { claimName: string } }[];
	const ws = vols.find((v) => v.name === "workspace");
	assert.ok(ws?.persistentVolumeClaim, "workspace 卷必须是 PVC（删除 Pod 不再丢未推送改动）");
	assert.equal(ws.persistentVolumeClaim.claimName, workspacePvcName("abc123"));
	assert.equal(ws.emptyDir, undefined, "workspace 不得再是 emptyDir");
	// 凭据面必须留在 emptyDir：.gitconfig 等只进 sandbox-home，绝不落持久卷
	const home = vols.find((v) => v.name === "sandbox-home");
	assert.ok(home?.emptyDir, "sandbox-home 必须仍是 emptyDir（凭据不落持久卷）");
	assert.ok(vols.find((v) => v.name === "tmp")?.emptyDir, "tmp 卷不受影响");
	// 给了 workspacePvc 而模板没有 workspace 卷 → 固定拒绝（模板/渲染器漂移）
	const noVol = join(REPO, "tests", "fixtures", "pod-template-novolume.test.yaml");
	assert.throws(() => renderPodManifest(noVol, {
		name: "p", sessionId: "s", image: "i", repo: "r", team: "t", workspacePvc: "perimeter-ws-x",
	}), /workspace 卷/);
});

test("W16：workspacePvcName 确定性派生且满足 DNS-1123/长度限制（W16-r1 加长摘要）", () => {
	const DNS1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
	for (const id of ["abc123", "Fix_Bug", "x".repeat(64), "___", "9startswithdigit"]) {
		const name = workspacePvcName(id);
		assert.ok(DNS1123.test(name), `PVC 名非法：${id} → ${name}`);
		assert.ok(name.length <= 63, `PVC 名超长：${name}（${name.length}）`);
	}
	// 同会话稳定（重建 Pod 复用同一卷的前提），不同会话不撞名（不跨会话共享卷）
	assert.equal(workspacePvcName("Fix_Bug"), workspacePvcName("Fix_Bug"));
	assert.notEqual(workspacePvcName("Fix_Bug"), workspacePvcName("fix-bug"));
	assert.notEqual(workspacePvcName("a"), workspacePvcName("b"));
	// W16-r1：名字里的摘要必须 ≥16 hex（round-1 审查：8 位短摘要下客户端可控 sessionId
	// 的碰撞余量不足）。真正的归属判定靠 session-id 注解，这里只断言降碰撞性。
	const digest = workspacePvcName("Fix_Bug").match(/[0-9a-f]{16}$/)?.[0];
	assert.ok(digest, "PVC 名尾部必须有 ≥16 位 hex 摘要");
	// 归属判定不靠名字：完整原始 sessionId 由注解携带（见下一条测试）
});

test("W16-r1：renderWorkspacePvcManifest 的形状、标签与归属注解", () => {
	const pvc = parseYaml(renderWorkspacePvcManifest({ sessionId: "abc123", repoUrl: "https://git.internal/org/app.git", namespace: "perimeter", size: "10Gi" })) as {
		kind?: string; metadata?: { name?: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
		spec?: { accessModes?: string[]; storageClassName?: string; resources?: { requests?: { storage?: string } } };
	};
	assert.equal(pvc.kind, "PersistentVolumeClaim");
	assert.equal(pvc.metadata?.name, workspacePvcName("abc123"));
	assert.equal(pvc.metadata?.namespace, "perimeter");
	// session 标签是有损 fragment（运维抓手）；app name 标签是运维按标签列出/清理的抓手
	assert.equal(pvc.metadata?.labels?.["perimeter.dev/session"], k8sNameFragment("abc123"));
	assert.equal(pvc.metadata?.labels?.["app.kubernetes.io/name"], "perimeter-sandbox-workspace");
	// W16-r1：信任锚是注解 —— 完整原始 sessionId + repoUrl 摘要（不写明文 URL）
	assert.equal(pvc.metadata?.annotations?.["perimeter.dev/session-id"], "abc123", "session-id 注解必须是完整原始 sessionId（碰撞时严格核验的依据）");
	const sha = createHash("sha256").update("https://git.internal/org/app.git").digest("hex");
	assert.equal(pvc.metadata?.annotations?.["perimeter.dev/repo-url-sha256"], sha, "repoUrl 以 sha256 摘要在案");
	assert.ok(!JSON.stringify(pvc).includes("git.internal"), "PVC manifest 不得写明文 repoUrl");
	assert.deepEqual(pvc.spec?.accessModes, ["ReadWriteOnce"]);
	assert.equal(pvc.spec?.resources?.requests?.storage, "10Gi");
	// storageClass 未给时不写字段（用集群默认）；给了才出现
	assert.equal(pvc.spec?.storageClassName, undefined);
	const withSc = parseYaml(renderWorkspacePvcManifest({ sessionId: "abc123", size: "5Gi", storageClass: "fast" })) as { spec?: { storageClassName?: string; resources?: { requests?: { storage?: string } } } };
	assert.equal(withSc.spec?.storageClassName, "fast");
	assert.equal(withSc.spec?.resources?.requests?.storage, "5Gi");
	// 无 repoUrl 流形：repo-url-sha256 注解写空串（按「无 repo」核验），session-id 照写
	const noRepo = parseYaml(renderWorkspacePvcManifest({ sessionId: "abc123", size: "10Gi" })) as { metadata?: { annotations?: Record<string, string> } };
	assert.equal(noRepo.metadata?.annotations?.["perimeter.dev/session-id"], "abc123");
	assert.equal(noRepo.metadata?.annotations?.["perimeter.dev/repo-url-sha256"], "");
});

test("session label 必须渲染出来 —— NetworkPolicy 的 selector 靠它", () => {
	// 漏掉这个 label 的后果最不该静默：Pod 照常起来，egress 限制却没生效
	const pod = render();
	// label value 存的是规范化后的片段，不是原始 sessionId ——
	// 原始值可能含大写/下划线或超长，K8s 会直接拒
	assert.equal(pod.metadata.labels["perimeter.dev/session"], k8sNameFragment("abc123"));

	const netpol = parseYaml(readFileSync(join(REPO, "deploy/networkpolicy.yaml"), "utf8"));
	const selector = netpol.spec.podSelector.matchLabels;
	// selector 为空时下面的循环不执行，这条测试会静默通过而什么都没测
	assert.ok(Object.keys(selector).length > 0, "NetworkPolicy 的 selector 不能为空");
	for (const [k, v] of Object.entries(selector)) {
		assert.equal(pod.metadata.labels[k], v, `Pod 缺少 NetworkPolicy 依赖的 label ${k}`);
	}
	// Pod 与 NetworkPolicy 必须同 namespace：netpol 是 namespace-scoped 的，
	// Pod 落到别的 ns 就完全不受 egress 约束
	assert.equal(pod.metadata.namespace, netpol.metadata.namespace);
});

test("镜像与策略作用域被写进去", () => {
	const pod = render();
	const c = pod.spec.containers[0];
	assert.equal(c.image, "registry.internal/customer-build:v7");
	const env = Object.fromEntries(c.env.map((e: { name: string; value: string }) => [e.name, e.value]));
	assert.equal(env.PERIMETER_REPO, "payments");
	assert.equal(env.PERIMETER_TEAM, "platform");
	// 策略文件路径来自模板，不该被覆盖
	assert.equal(env.PERIMETER_POLICY_FILE, "/etc/perimeter/policy.yaml");
});

test("runtimeClass 可显式去掉 —— 集群没装 gVisor 时留着会让 Pod 一直 pending", () => {
	assert.equal(render().spec.runtimeClassName, "gvisor", "默认保留模板里的值");
	assert.equal(render({ runtimeClass: null }).spec.runtimeClassName, undefined);
	assert.equal(render({ runtimeClass: "kata" }).spec.runtimeClassName, "kata");
});

test("模板里的安全设置原样保留 —— 渲染不该稀释它们", () => {
	const sc = render().spec.containers[0].securityContext;
	assert.equal(sc.readOnlyRootFilesystem, true);
	assert.equal(sc.allowPrivilegeEscalation, false);
	assert.deepEqual(sc.capabilities.drop, ["ALL"]);
	assert.equal(render().spec.securityContext.runAsNonRoot, true);
});

function subPathMounts(pod: ReturnType<typeof render>): { mountPath: string; subPath: string }[] {
	return (pod.spec.containers[0].volumeMounts as { name: string; mountPath: string; subPath?: string }[])
		.filter((m) => m.subPath)
		.map((m) => ({ mountPath: m.mountPath, subPath: m.subPath! }));
}

function initCommand(pod: ReturnType<typeof render>): string {
	const init = (pod.spec.initContainers ?? []) as { name: string; command?: string[] }[];
	assert.equal(init.length, 1, "预创建 init 恰好一个");
	assert.equal(init[0]!.name, "prepare-protected-files");
	return init[0]!.command!.join(" ");
}

test("文件型受保护 subPath 必须由 init 预创建 —— kubelet 自动建的是目录（W13 真实集群实测）", () => {
	const pod = render();
	const cmd = initCommand(pod);
	const list = cmd.match(/for f in ([^;]+);/)?.[1]?.split(/\s+/) ?? [];
	assert.ok(list.length > 0, "init 命令里必须有文件创建列表");
	// 目录型条目集合与模板内注释一致：kubelet 自动建目录即可，不需要预创建。
	const DIR_SUBPATHS = new Set([".aws", ".buildkite", ".clinerules", ".circleci", ".git/hooks", ".github/workflows", ".pi", ".ssh", "secrets"]);
	const fileLike = subPathMounts(pod).filter((m) => !DIR_SUBPATHS.has(m.subPath));
	assert.ok(fileLike.length > 0, "模板里必须存在文件型 subPath，否则本测试测的是空集");
	assert.ok(fileLike.some((m) => m.subPath === ".git/config"), ".git/config 必须在列（容器内 clone 依赖它不是目录）");
	for (const m of fileLike) {
		assert.ok(list.includes(m.subPath), `init 预创建列表缺少 ${m.subPath}（挂载点 ${m.mountPath}）`);
	}
	// 目录型条目不在文件创建列表里，但 .git 父目录必须先建
	assert.ok(cmd.includes("mkdir -p /workspace/.git"));
});

test("clone 型会话（clonePending）：repo-clone init 在列且排最前，subPath 保护挂载保留（W13-r1）", () => {
	const pod = render({ clonePending: true, repoUrl: "https://git.internal/org/app.git" });
	const inits = (pod.spec.initContainers ?? []) as { name: string; command?: string[]; env?: { name: string; value: string }[] }[];
	assert.equal(inits[0]!.name, "repo-clone", "repo-clone 必须排最前：clone 要求空目录，保护条目在 clone 后补齐");
	assert.ok(inits.some((c) => c.name === "prepare-protected-files"), "预创建 init 必须保留（clone 后幂等补齐缺失条目）");
	// 受保护 subPath 挂载整组保留 —— 保护路径在 OS 层全程在场（round-1 P1 修复的核心）
	const left = subPathMounts(pod);
	assert.ok(left.some((m) => m.subPath === ".git/config"), ".git/config 的 RO subPath 必须在");
	assert.ok(left.some((m) => m.subPath === "AGENTS.md"), "AGENTS.md 的 RO subPath 必须在");
	// repo-clone 的命令：有界等待凭据 + 协议面锁死旗标（与 Session 容器内 clone 同款，P2-5 对称）；
	// W16-r1：复用快路（.git 存在 → 核验 remote.origin.url 后跳过 clone；信任锚是网关侧
	 // PVC 注解，agent 可写的标记文件已废弃 —— 行为级验证见 sandbox-workspace-pvc.test.ts）
	const cmd = inits[0]!.command!.join(" ");
	assert.ok(cmd.includes("protocol.ext.allow=never") && cmd.includes("protocol.file.allow=never"), "clone 必须前置协议锁死旗标");
	assert.ok(/\.gitconfig/.test(cmd), "必须等网关投递的 .gitconfig（凭据文件）出现");
	assert.ok(/240/.test(cmd), "等待必须有界（240×0.5s=120s，超时非零退出）");
	assert.ok(!/perimeter-origin/.test(cmd), "不得再读写 agent 可写的 perimeter-origin 标记（round-1 P1：不能作信任依据）");
	assert.ok(/config --get remote\.origin\.url/.test(cmd), "复用前必须比对 .git/config 的 remote.origin.url（agent 只读 subPath，不可篡改）");
	assert.ok(/rev-parse --git-dir/.test(cmd), "复用前必须确认 .git 完整");
	assert.ok(cmd.includes("exit 1"), "origin 不一致/缺失必须非零退出（fail-closed，不覆盖）");
	// W16-r2：clone/复用结果必须写入 terminationMessagePath（reused/cloned）—— 网关
	// 复用判定的唯一来源（state.terminated.message），不得依赖轮询时序/cp 成败推断
	assert.ok(/echo reused > \/dev\/termination-log/.test(cmd), "复用分支必须写 terminationMessage=reused");
	assert.ok(/clone -q -- "\$PERIMETER_REPO_URL" [^;]+ && echo cloned > \/dev\/termination-log/.test(cmd), "clone 成功分支必须写 terminationMessage=cloned（失败不写）");
	// clone 地址只进 repo-clone 的 env，不进 agent 容器
	const rcEnv = Object.fromEntries(inits[0]!.env?.map((e) => [e.name, e.value]) ?? []);
	assert.equal(rcEnv.PERIMETER_REPO_URL, "https://git.internal/org/app.git");
	const agentEnv = Object.fromEntries(
		(pod.spec.containers[0].env as { name: string; value: string }[]).map((e) => [e.name, e.value]),
	);
	assert.equal(agentEnv.PERIMETER_REPO_URL, undefined, "clone 地址不得进 agent 容器");
	// 安全设置不受门控影响
	assert.equal(pod.spec.containers[0].securityContext.readOnlyRootFilesystem, true);
});

test("clonePending 而 repoUrl 缺失 → 渲染拒绝（占位符会残留在产物里）", () => {
	assert.throws(() => render({ clonePending: true }), /repoUrl/);
});

test("渲染器只按名增删 repo-clone：自定义模板的其他 init/subPath 不被无差别删除（W13-r1）", () => {
	const customTemplate = join(REPO, "tests", "fixtures", "pod-template-custom.test.yaml");
	const plain = parseYaml(renderPodManifest(customTemplate, {
		name: "p1", sessionId: "s1", image: "i:1", repo: "r", team: "t",
	})) as { spec: { initContainers?: { name: string }[]; containers: { volumeMounts: { subPath?: string }[] }[] } };
	// 非 clone：只移除 repo-clone，自定义 init 与 subPath 原样保留
	assert.deepEqual((plain.spec.initContainers ?? []).map((c) => c.name), ["my-own-init"]);
	assert.ok(plain.spec.containers[0]!.volumeMounts.some((m) => m.subPath === "custom-ro.txt"));
	// clone：repo-clone 排最前，自定义组件仍然保留
	const cloning = parseYaml(renderPodManifest(customTemplate, {
		name: "p2", sessionId: "s2", image: "i:1", repo: "r", team: "t",
		clonePending: true, repoUrl: "https://git.internal/app.git",
	})) as { spec: { initContainers?: { name: string }[]; containers: { volumeMounts: { subPath?: string }[] }[] } };
	assert.deepEqual(cloning.spec.initContainers!.map((c) => c.name), ["repo-clone", "my-own-init"]);
	assert.ok(cloning.spec.containers[0]!.volumeMounts.some((m) => m.subPath === "custom-ro.txt"));
});

test("clone 型会话要求模板里有 repo-clone init —— 缺了固定拒绝，不做删保护回退", () => {
	const noCloneTemplate = join(REPO, "tests", "fixtures", "pod-template-nonclone.test.yaml");
	assert.throws(() => renderPodManifest(noCloneTemplate, {
		name: "p", sessionId: "s", image: "i", repo: "r", team: "t",
		clonePending: true, repoUrl: "https://git.internal/app.git",
	}), /repo-clone/);
});

test("clonePending 与 repoUrl 接线：provisionPlan 传入的 clonePending 取自 ctx.repoUrl，保护挂载保留", () => {
	const b = new KubectlBackend({ podTemplate: "p-{session}", namespace: "ns", templatePath: TEMPLATE, image: "i:1" });
	const base = { sessionId: "s1", workspace: "/w", extensionPath: "", policyFile: "/p", env: {} };
	const plain = parseYaml(b.provisionPlan(base)!.manifest) as { spec: { initContainers?: { name: string }[] } };
	assert.deepEqual((plain.spec.initContainers ?? []).map((c) => c.name), ["prepare-protected-files"], "非 clone 不渲染 repo-clone");
	const cloning = parseYaml(b.provisionPlan({ ...base, repoUrl: "https://git.internal/app.git" })!.manifest) as {
		spec: { initContainers?: { name: string }[] };
	};
	assert.deepEqual(cloning.spec.initContainers!.map((c) => c.name), ["repo-clone", "prepare-protected-files"], "clone 会话启用 repo-clone 且排最前");
});

test("gatewayId 进 label —— 两个网关共用一个集群时不会互删对方的 Pod", () => {
	assert.equal(render().metadata.labels["perimeter.dev/gateway"], undefined);
	assert.equal(render({ gatewayId: "gw-a" }).metadata.labels["perimeter.dev/gateway"], "gw-a");
});

test("模板不是 Pod 时直接报错，而不是 apply 一份垃圾", () => {
	assert.throws(() => renderPodManifest(join(REPO, "deploy/networkpolicy.yaml"), {
		name: "n",
		sessionId: "x",
		image: "i",
		repo: "r",
		team: "t",
	}), /不是 Pod/);
});

test("sessionId 规范化后必须满足 K8s 的名字与 label 约束", () => {
	// sessionId 是客户端可指定的（网关只校验 [A-Za-z0-9_-]{1,64}），
	// 而 K8s 的 Pod 名要符合 DNS-1123、label value 上限 63 字符。
	// schema 校验对这两条完全看不出来 —— 官方 schema 里它们都是裸 string。
	const DNS1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
	const LABEL = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

	const inputs = [
		"a",
		"abc123",
		"Fix_Bug", // 大写 + 下划线：K8s 拒
		"abc-", // 以连字符结尾：K8s 拒
		"-abc",
		"___",
		"UPPER_CASE_ID",
		"x".repeat(64), // 顶格长度：label value 会超 63
		"9startswithdigit",
		"a-b_c-D",
	];
	for (const id of inputs) {
		const frag = k8sNameFragment(id);
		assert.ok(DNS1123.test(`perimeter-${frag}`), `Pod 名非法：${id} → perimeter-${frag}`);
		assert.ok(LABEL.test(frag) && frag.length <= 63, `label value 非法：${id} → ${frag}（${frag.length} 字符）`);
	}
});

test("规范化不同的 sessionId 不会撞名", () => {
	// Fix_Bug 与 fix-bug 规范化后同形，靠原始值的 hash 区分 ——
	// 撞名会让两个会话共用一个 Pod，或让后一个 create 失败
	assert.notEqual(k8sNameFragment("Fix_Bug"), k8sNameFragment("fix-bug"));
	assert.notEqual(k8sNameFragment("a_b"), k8sNameFragment("a-b"));
	// 同一个输入必须稳定，否则 cleanup 找不回自己建的 Pod
	assert.equal(k8sNameFragment("Fix_Bug"), k8sNameFragment("Fix_Bug"));
});

test("kubectl exec 的 argv：命名空间与容器都要带上，工作目录靠 cd", () => {
	const b = new KubectlBackend({ podTemplate: "sbx-{session}", namespace: "agents", container: "sandbox" });
	const args = b.execArgs("s1", "/workspace", "node --test");
	assert.equal(args[0], "exec");
	// Pod 名带 gatewayId 派生的后缀（两个网关共用集群时防撞名），这里只认会话那半段
	assert.match(String(args[1]), /^sbx-s1-/);
	assert.ok(args.includes("-n") && args.includes("agents"), "漏了 namespace 会打到 default 去");
	assert.ok(args.includes("-c") && args.includes("sandbox"));
	// `--` 之后 kubectl 不再解析，验收命令里的 -flag 才不会被它吃掉
	const dashdash = args.indexOf("--");
	assert.ok(dashdash > 0 && args[dashdash + 1] === "/bin/sh");
	// kubectl exec 没有 -w，工作目录只能 cd；路径要引起来，带空格的挂载点才不会拆成两个词
	assert.equal(args.at(-1), 'cd "/workspace" && node --test');
});

// ── W13-r1：repo-clone init 投递与 runtimeClass fail-closed 门 ──────────────

test("initStatus 三态分类：running 可投递 / failed 立即报错 / waiting 继续轮", () => {
	// Pod 刚建出来时 initContainerStatuses 还是空/缺失
	assert.equal(initStatus("", "repo-clone"), "waiting");
	assert.equal(initStatus("null", "repo-clone"), "waiting");
	assert.equal(initStatus("not-json", "repo-clone"), "waiting");
	// running
	const running = JSON.stringify([{ name: "repo-clone", state: { running: { startedAt: "t" } } }]);
	assert.equal(initStatus(running, "repo-clone"), "running");
	// 同名容器不在列表（模板里没有这个 init）→ waiting（等超时路径收口）
	assert.equal(initStatus(JSON.stringify([{ name: "other", state: { running: {} } }]), "repo-clone"), "waiting");
	// 非零退出 → failed（clone 失败/凭据超时，不白等）
	const failed = JSON.stringify([{ name: "repo-clone", state: { terminated: { exitCode: 1, reason: "Error" } } }]);
	assert.equal(initStatus(failed, "repo-clone"), "failed");
	// exit 0 的 terminated → done（init 链完成，可直接等 Ready）
	const done = JSON.stringify([{ name: "repo-clone", state: { terminated: { exitCode: 0, reason: "Completed" } } }]);
	assert.equal(initStatus(done, "repo-clone"), "done");
});

test("clone 投递 argv：凭据必须 -c repo-clone 显式投给 init；init 状态轮询 argv 形状", () => {
	const b = new KubectlBackend({ podTemplate: "sbx-{session}", namespace: "agents" });
	const ctx = { sessionId: "s1", workspace: "/w", home: "/host/home", extensionPath: "", policyFile: "/p", env: {} };
	const cp = b.cloneCpArgs(ctx);
	assert.equal(cp[0], "cp");
	assert.ok(cp.includes("/host/home/."), "尾部 /. 复制目录内容");
	assert.match(cp[3] ?? "", /^sbx-s1-/, "目标 Pod 名要规范化");
	assert.ok(cp.includes("-c") && cp.includes("repo-clone"), "凭据必须投给 repo-clone init（agent 未启动，无默认容器可落）");
	assert.ok(cp.includes("-n") && cp.includes("agents"));
	const poll = b.cloneInitStatusArgs("s1");
	assert.equal(poll[0], "get");
	assert.match(poll.join(" "), /jsonpath=\{\.status\.initContainerStatuses\}/);
});

test("provisionPlan：最终 manifest 缺 runtimeClassName 默认拒绝；显式开关才放行（W13-r1 fail-closed 门）", () => {
	// 模板覆盖去掉了 runtimeClassName（生产上即 PERIMETER_SANDBOX_TEMPLATE 指向无字段的模板）
	const noRcTemplate = join(REPO, "tests", "fixtures", "pod-template-nonclone.test.yaml");
	const b = new KubectlBackend({ podTemplate: "p-{session}", namespace: "ns", templatePath: noRcTemplate, image: "i:1" });
	const ctx = { sessionId: "s1", workspace: "/w", extensionPath: "", policyFile: "/p", env: {} };
	const saved = process.env.PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS;
	try {
		delete process.env.PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS;
		assert.throws(() => b.provisionPlan(ctx), /runtimeClassName/, "未设开关时必须固定类别拒绝");
		process.env.PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS = "1";
		const plan = b.provisionPlan(ctx);
		assert.ok(plan, "显式开关放行");
		assert.ok(!/runtimeClassName/.test(plan!.manifest), "放行产物仍无 runtimeClassName（本地演练的明知偏差）");
	} finally {
		if (saved === undefined) delete process.env.PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS;
		else process.env.PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS = saved;
	}
});
