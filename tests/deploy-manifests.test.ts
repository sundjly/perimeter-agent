import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseAllDocuments } from "yaml";
import { WebSocket } from "ws";
import { AuditLog } from "../src/audit/log.ts";
import { KubectlBackend } from "../src/gateway/execution-backend.ts";
import { acquireKernelLock, KernelLockError } from "../src/kernel-lock.ts";
import { signGrant } from "../src/gitproxy/grants.ts";
import { ModelGateway } from "../src/modelgw/server.ts";
import { GitCredentialProxy } from "../src/gitproxy/server.ts";
import { runBackup } from "../scripts/backup.ts";
import { runRestore } from "../scripts/restore.ts";
import { BackupError } from "../scripts/backup-common.ts";

/**
 * 控制面部署清单与镜像的安全不变量（W12；r1 扩展：语义化网络断言、restricted 全覆盖、
 * 三入口进程级正控/负控/同卷重启、审计 CLI 退出码）。
 *
 * 清单是部署承诺的载体：这里的断言钉死「restricted 档、默认不挂 token、单实例独占、
 * 镜像必须 digest 引用、Secret 无明文、网络默认拒绝且无公网出站」这些不能靠肉眼评审
 * 保持的性质。manifest 是 YAML 而不是代码，唯一的防线就是解析后再断言。
 *
 * 边界要说准确：本测试证明的是**清单形状与入口进程在本机的启动语义**。清单合法 ≠
 * 集群会接受，更 ≠ 真实出口/CNI 行为正确（那部分 external_blocked，见 deployment.md）。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MANIFEST_PATH = join(REPO, "deploy", "control-plane.yaml");
const EGRESS_EXAMPLE_PATH = join(REPO, "deploy", "control-plane-egress.example.yaml");
const DOCKERFILE_PATH = join(REPO, "deploy", "control-plane.Dockerfile");

// uniqueKeys 默认 true：同名 env 写两遍会在解析期直接报错（真错过一次就不好查）。
// 解析错误（含重复键）必须显式检查 —— toJSON() 会静默取后者覆盖前者，守卫会被绕过。
const parseManifestDocs = (path: string): Record<string, any>[] =>
	parseAllDocuments(readFileSync(path, "utf8")).map((d) => {
		if (d.errors.length > 0) throw new Error(`${path} YAML 解析错误（含重复键）：${d.errors[0]!.message}`);
		return d.toJSON();
	}).filter((x): x is Record<string, any> => x !== null && typeof x === "object");
const MANIFEST = parseManifestDocs(MANIFEST_PATH);
const EGRESS_EXAMPLE = parseManifestDocs(EGRESS_EXAMPLE_PATH);
const DOCKERFILE = readFileSync(DOCKERFILE_PATH, "utf8");

const byKind = (kind: string, docs: Record<string, any>[] = MANIFEST) => docs.filter((d) => d.kind === kind);
const byName = (kind: string, name: string, docs: Record<string, any>[] = MANIFEST) =>
	byKind(kind, docs).find((d) => d.metadata?.name === name);
const deployments = byKind("Deployment");
const podSpecs = deployments.map((d) => d.spec.template.spec);
const containers = podSpecs.flatMap((s: any) => s.containers);
/** 含 initContainers 的全部容器：镜像/敏感 env/securityContext 断言都必须覆盖它们 */
const allContainers = podSpecs.flatMap((s: any) => [...(s.containers ?? []), ...(s.initContainers ?? [])]);
const podLabelOf = (i: number) => deployments[i]!.spec.template.metadata.labels["app.kubernetes.io/name"];
const envOf = (name: string) => (c: any) => (c.env as any[]).find((e) => e.name === name);

// ── 清单不变量 ──────────────────────────────────────────────

test("清单包含全部控制面资源，且不存在任何 Secret 资源（只引用名字）", () => {
	const kinds = MANIFEST.map((d) => d.kind).sort();
	assert.deepEqual([...new Set(kinds)].sort(), [
		"Deployment", "Namespace", "NetworkPolicy", "PersistentVolumeClaim", "Role", "RoleBinding", "Service", "ServiceAccount",
	]);
	assert.equal(byKind("Deployment").length, 3);
	assert.equal(byKind("ServiceAccount").length, 3);
	assert.equal(byKind("NetworkPolicy").length, 3);
	// Secret 绝不入库：清单里不出现 data/stringData 键
	for (const d of MANIFEST) {
		assert.ok(!("data" in d), `${d.kind} 不应携带 data`);
		assert.ok(!("stringData" in d), `${d.kind} 不应携带 stringData`);
	}
});

test("无 hostPath / docker.sock / privileged / hostNetwork·PID·IPC", () => {
	for (const spec of podSpecs) {
		assert.notEqual(spec.hostNetwork, true);
		assert.notEqual(spec.hostPID, true);
		assert.notEqual(spec.hostIPC, true);
		for (const v of spec.volumes ?? []) assert.ok(!("hostPath" in v), "禁止 hostPath 卷");
		for (const c of [...spec.containers, ...(spec.initContainers ?? [])]) {
			assert.notEqual(c.securityContext?.privileged, true);
			assert.ok(!c.securityContext?.capabilities?.add?.length, "不得新增 capability");
			for (const m of c.volumeMounts ?? []) {
				assert.ok(!String(m.mountPath).includes("docker.sock"), "禁止挂载 docker.sock");
			}
		}
	}
});

test("全部容器（含 initContainers）满足 Pod Security restricted，容器层不得削弱 Pod 层", () => {
	for (const spec of podSpecs) {
		// Pod 层
		assert.equal(spec.securityContext.runAsNonRoot, true);
		assert.equal(spec.securityContext.seccompProfile?.type, "RuntimeDefault");
		// 容器层（含 initContainers）：缺省时继承 Pod 层；显式出现时只许同等强度
		for (const c of [...spec.containers, ...(spec.initContainers ?? [])]) {
			const sc = c.securityContext ?? {};
			assert.equal(sc.allowPrivilegeEscalation, false, c.name);
			assert.equal(sc.readOnlyRootFilesystem, true, c.name);
			assert.deepEqual(sc.capabilities?.drop, ["ALL"], c.name);
			if (sc.runAsNonRoot !== undefined) assert.equal(sc.runAsNonRoot, true, c.name);
			if (sc.seccompProfile?.type !== undefined) assert.equal(sc.seccompProfile.type, "RuntimeDefault", c.name);
			assert.ok(!sc.capabilities?.add?.length, `${c.name} 不得 add capabilities`);
		}
	}
});

test("SA 默认不自动挂 token；唯一例外是 gateway Pod 显式打开（kubectl 后端）", () => {
	for (const sa of byKind("ServiceAccount")) assert.equal(sa.automountServiceAccountToken, false, sa.metadata.name);
	for (const [i, spec] of podSpecs.entries()) {
		if (podLabelOf(i) === "perimeter-gateway") {
			assert.equal(spec.automountServiceAccountToken, true, "kubectl 后端需要 in-cluster 凭据");
		} else {
			assert.notEqual(spec.automountServiceAccountToken, true, podLabelOf(i));
		}
	}
});

test("三个 Deployment 全部单实例 Recreate（持久单写：stateRoot/审计链/预算账本都不允许滚动重叠）", () => {
	for (const d of deployments) {
		assert.equal(d.spec.replicas, 1, d.metadata.name);
		assert.equal(d.spec.strategy.type, "Recreate", d.metadata.name);
	}
	assert.ok(byName("Deployment", "perimeter-gateway")!.spec.template.spec.terminationGracePeriodSeconds >= 45, "宽限期覆盖 drain");
});

test("镜像必须是 digest 引用（不接受浮动 tag；含 initContainers）", () => {
	for (const c of allContainers) {
		// 部署前占位符是 REGISTRY/...@sha256:DIGEST（deployment.md §2），真实推送后为 64 位 hex；
		// 无论哪种形态，都必须带 @sha256: —— 浮动 tag 在这里直接红
		assert.match(c.image, /@sha256:[A-Za-z0-9]{6,}$/, c.name);
	}
});

test("RBAC 不含通配符，不读 secrets；沙箱 Pod 权限逐项对应 KubectlBackend 实际命令", () => {
	for (const role of byKind("Role")) {
		for (const rule of role.rules) {
			for (const verb of rule.verbs) assert.notEqual(verb, "*", "禁止 verbs 通配");
			for (const res of rule.resources) {
				assert.notEqual(res, "*", "禁止 resources 通配");
				assert.notEqual(res, "secrets", "控制面不需要读 secrets（凭据经 env 注入）");
			}
			for (const g of rule.apiGroups) assert.notEqual(g, "*", "禁止 apiGroups 通配");
		}
	}
	const role = byName("Role", "perimeter-sandbox-pods")!;
	// KubectlBackend：create/delete（provision/cleanup）、get/list/watch（wait/reap）、pods/exec create（exec/cp）
	assert.deepEqual(
		role.rules.find((r: any) => r.resources.includes("pods")),
		{ apiGroups: [""], resources: ["pods"], verbs: ["create", "delete", "get", "list", "watch"] },
	);
	assert.deepEqual(
		role.rules.find((r: any) => r.resources.includes("pods/exec")),
		{ apiGroups: [""], resources: ["pods/exec"], verbs: ["create"] },
	);
	// W16：workspace PVC 的 ensure（get -o json / create -f）与显式释放（delete --ignore-not-found）；
	// 逐动词逐资源，无 list/watch —— PVC 名由会话 id 确定性派生，逐个 get 即可
	assert.deepEqual(
		role.rules.find((r: any) => r.resources.includes("persistentvolumeclaims")),
		{ apiGroups: [""], resources: ["persistentvolumeclaims"], verbs: ["create", "delete", "get"] },
	);
});

test("凭据 env 只走 Secret 引用（含 initContainers）：名称含 TOKEN/KEY/SECRET/PASSWORD 的 env 禁止明文 value", () => {
	const allowed = new Set(["perimeter-gateway-secrets", "perimeter-modelgw-secrets", "perimeter-gitproxy-secrets"]);
	for (const c of allContainers) {
		for (const env of c.env ?? []) {
			const ref = env.valueFrom?.secretKeyRef?.name;
			if (ref !== undefined) assert.ok(allowed.has(ref), `${c.name}/${env.name} 引用了未文档化的 Secret`);
			if (/TOKEN|KEY|SECRET|PASSWORD/i.test(env.name)) {
				assert.ok(ref, `${c.name}/${env.name} 是敏感 env，必须来自 secretKeyRef`);
				assert.equal(env.value, undefined, `${c.name}/${env.name} 禁止明文 value`);
			}
		}
	}
});

test("有效 UID 不得为 0：Pod/容器层显式 runAsUser 一律非 0（未显式时由镜像 USER 非 root 兑现）", () => {
	for (const spec of podSpecs) {
		const podUid = spec.securityContext.runAsUser;
		if (podUid !== undefined) assert.notEqual(podUid, 0, "Pod 层 runAsUser 不得为 0");
		for (const c of [...spec.containers, ...(spec.initContainers ?? [])]) {
			// 有效 UID = 容器显式值，否则 Pod 层值；两者任一显式为 0 都违反 restricted
			const effective = c.securityContext?.runAsUser ?? podUid;
			assert.notEqual(effective, 0, `${c.name} 有效 runAsUser 不得为 0`);
		}
	}
});

test("gateway 探针 httpGet+httpHeaders，Host 与 PERIMETER_ALLOWED_HOSTS 同步（K8s 探针支持 httpHeaders）", () => {
	const gw = containers.find((c: any) => c.name === "gateway")!;
	const allowed = envOf("PERIMETER_ALLOWED_HOSTS")(gw).value.split(",").map((s: string) => s.trim());
	const paths = new Set<string>();
	for (const probe of [gw.readinessProbe, gw.livenessProbe, gw.startupProbe]) {
		assert.equal(probe.httpGet.port, 8787);
		const host = probe.httpGet.httpHeaders?.find((h: any) => h.name === "Host")?.value;
		assert.ok(host, "探针必须经 httpHeaders 显式设 Host（否则 Pod IP Host 过不了入口校验）");
		assert.ok(allowed.includes(host), `探针 Host ${host} 必须出现在 PERIMETER_ALLOWED_HOSTS`);
		paths.add(probe.httpGet.path);
	}
	assert.deepEqual([...paths].sort(), ["/livez", "/readyz"]);
});

test("modelgw/gitproxy 探针打 /healthz（两服务无 Host 校验，httpGet 可用）", () => {
	for (const name of ["modelgw", "gitproxy"]) {
		const c = containers.find((x: any) => x.name === name)!;
		assert.equal(c.readinessProbe.httpGet.path, "/healthz", name);
		assert.equal(c.livenessProbe.httpGet.path, "/healthz", name);
	}
});

test("W20-r2：gitproxy 挂 policy ConfigMap + PUSH 闸 env + /tmp 磁盘 emptyDir（push 闸资源边界）", () => {
	const c = containers.find((x: any) => x.name === "gitproxy")!;
	const env = Object.fromEntries((c.env ?? []).map((e: any) => [e.name, e.value ?? e.valueFrom?.secretKeyRef?.name ?? ""]));
	assert.equal(env.PERIMETER_GITPROXY_POLICY_FILE, "/etc/perimeter/policy/policy.yaml", "production 入口强制要求该 env，缺失即 fail-closed 启动");
	const mounts = (c.volumeMounts ?? []).map((m: any) => m);
	const policyMount = mounts.find((m: any) => m.name === "policy");
	assert.ok(policyMount, "gitproxy 必须挂 policy 卷（与网关/沙箱同一份 ConfigMap）");
	assert.equal(policyMount.readOnly, true);
	const vol = podSpecs.find((s: any) => s.containers.some((x: any) => x.name === "gitproxy")).volumes.find((v: any) => v.name === "policy");
	assert.equal(vol.configMap.name, "perimeter-policy", "与 gen:policy-cm 产物同名（单一事实来源）");
	const tmp = podSpecs.find((s: any) => s.containers.some((x: any) => x.name === "gitproxy")).volumes.find((v: any) => v.name === "tmp");
	assert.ok(tmp.emptyDir, "gitproxy /tmp 必须是 emptyDir（readOnlyRootFilesystem 下 push 闸落盘/临时 bare 仓库承载）");
	assert.equal(tmp.emptyDir.medium, undefined, "不用 tmpfs：512MiB decoded 上限 × 2 文件 + git 对象，Memory medium 会吃节点内存");
	assert.ok(tmp.emptyDir.sizeLimit, "必须设 sizeLimit（防无界盘占用）");
});

test("git-proxy 服务名/标签/端口与生成的沙箱出口策略保持合同", () => {
	// deploy/networkpolicy.yaml 放通「标签 app.kubernetes.io/name=git-proxy 的 Pod 的 8080」，
	// 这里钉死清单侧不再漂移（标签、Service 名、端口三处一致）
	const svc = byName("Service", "git-proxy")!;
	assert.equal(svc.spec.ports[0].port, 8080);
	const i = deployments.findIndex((d) => d.metadata.name === "perimeter-gitproxy");
	assert.equal(podLabelOf(i), "git-proxy");
	assert.equal(containers[i].ports[0].containerPort, 8080);
});

test("清单 env 自洽：internal Host 是本 Service 名:端口；repoUrl 已在 GIT_REPOS 登记", () => {
	const gw = containers.find((c: any) => c.name === "gateway")!;
	// PERIMETER_INTERNAL_HOSTS 的每一项都必须是本清单里真实存在的 service:port
	const svcAddrs = new Set<string>();
	for (const svc of byKind("Service")) {
		for (const p of svc.spec.ports) svcAddrs.add(`${svc.metadata.name}:${p.port}`);
	}
	for (const h of envOf("PERIMETER_INTERNAL_HOSTS")(gw).value.split(",").map((s: string) => s.trim())) {
		assert.ok(svcAddrs.has(h), `内部 Host ${h} 必须是清单内 service:port`);
	}
	// PERIMETER_REPO_URL 的 host/path 必须已在 PERIMETER_GIT_REPOS 登记（对齐 scmGrantRepo 口径）
	const repoUrl = new URL(envOf("PERIMETER_REPO_URL")(gw).value);
	const name = `${repoUrl.host}/${repoUrl.pathname.replace(/^\/+/, "").replace(/\/+$/, "")}`;
	const repos = JSON.parse(envOf("PERIMETER_GIT_REPOS")(gw).value) as { name: string }[];
	assert.ok(repos.some((r) => r.name === name), `repoUrl 登记名 ${name} 必须出现在 PERIMETER_GIT_REPOS`);
	// gitGrants 三件套与 gitproxy 轮询所需 env 全部在位（production fail-closed 组合）
	for (const n of ["PERIMETER_GIT_GRANT_MASTER_KEY", "PERIMETER_GIT_REGISTRY_INTERNAL_TOKEN", "PERIMETER_GIT_WRITE_REFS", "PERIMETER_EXEC_BACKEND", "PERIMETER_EXEC_NAMESPACE", "PERIMETER_SANDBOX_IMAGE"]) {
		assert.ok(envOf(n)(gw), `gateway 缺 ${n}`);
	}
	assert.equal(envOf("PERIMETER_EXEC_BACKEND")(gw).value, "kubectl");
});

test("W22：push 审批绑定通道两端 env 在位（gitproxy APPROVALS_URL + gateway TTL，internalToken 同源）", () => {
	const gp = containers.find((x: any) => x.name === "gitproxy")!;
	const gw = containers.find((x: any) => x.name === "gateway")!;
	const gpEnv = Object.fromEntries((gp.env ?? []).map((e: any) => [e.name, e.value ?? ""]));
	const gwEnv = Object.fromEntries((gw.env ?? []).map((e: any) => [e.name, e.value ?? ""]));
	// gitproxy 侧：审批通道端点指向网关 internal service（未配置 = 命中保护路径维持硬拒）
	assert.equal(gpEnv.PERIMETER_GITPROXY_APPROVALS_URL, "http://perimeter-gateway:8787/internal/git/push-approvals");
	assert.ok(gpEnv.PERIMETER_GITPROXY_REGISTRY_URL, "审批通道与 registry 轮询同一认证域（internalToken 同源，registry 必在位）");
	// gateway 侧：审批 registry 开关（待审批 TTL 30min；值非法启动即拒）
	assert.equal(gwEnv.PERIMETER_PUSH_APPROVALS_TTL_MS, "1800000");
});

// ── NetworkPolicy 语义断言（主清单 + egress 示例文件）───────

const TEST_NETS = ["192.0.2.", "198.51.100.", "203.0.113."];
const isSelectorPeer = (p: any) =>
	typeof p === "object" && p !== null && !Array.isArray(p) && ["podSelector", "namespaceSelector", "ipBlock"].some((k) => k in p);

function assertPolicySemantics(policies: Record<string, any>[]) {
	for (const np of policies) {
		assert.ok(np.spec.policyTypes.includes("Ingress") || np.spec.policyTypes.includes("Egress"), np.metadata.name);
		for (const rule of np.spec.ingress ?? []) {
			assert.ok(Array.isArray(rule.from) && rule.from.length > 0, `${np.metadata.name} ingress 必须有非空 from`);
			for (const peer of rule.from) assert.ok(isSelectorPeer(peer), `${np.metadata.name} 禁止空 peer {}（等于放行全体）`);
		}
		for (const rule of np.spec.egress ?? []) {
			assert.ok(Array.isArray(rule.to) && rule.to.length > 0, `${np.metadata.name} egress 必须有非空 to`);
			for (const peer of rule.to) assert.ok(isSelectorPeer(peer), `${np.metadata.name} 禁止空 peer {}`);
		}
		// 禁公网裸放通：0.0.0.0/0 与 ::/0 一律不允许（含 except 也不行 —— 公网宽放收进示例文件并逐条审批）
		const cidrs = (JSON.stringify(np.spec).match(/"cidr":"([^"]+)"/g) ?? [])
			.map((s) => /"cidr":"([^"]+)"/.exec(s)?.[1] ?? "");
		for (const cidr of cidrs) {
			assert.ok(!["0.0.0.0/0", "::/0"].includes(cidr), `${np.metadata.name} 禁止 ${cidr} 裸放通`);
			assert.ok(TEST_NETS.some((p) => cidr.startsWith(p)), `${np.metadata.name} 的 ipBlock ${cidr} 必须是 TEST-NET 占位（真实端点由部署方替换）`);
		}
	}
}

test("主清单三条 NetworkPolicy：双向默认拒绝、语义化放行、无公网出站", () => {
	const policies = byKind("NetworkPolicy");
	assertPolicySemantics(policies);
	for (const np of policies) {
		assert.deepEqual(np.spec.policyTypes.sort(), ["Egress", "Ingress"], np.metadata.name);
	}
	const gw = byName("NetworkPolicy", "perimeter-gateway-netpol")!;
	// 入站：入口层占位（namespaceSelector+podSelector 都在，须人工替换）+ 同 ns gitproxy
	assert.equal(gw.spec.ingress.length, 1);
	const from = gw.spec.ingress[0].from;
	assert.equal(from.length, 2);
	assert.ok(from[0].namespaceSelector && from[0].podSelector, "入口层 peer 必须同时带 namespace 与 pod 标签（人工替换占位）");
	assert.match(from[0].namespaceSelector.matchLabels["kubernetes.io/metadata.name"], /replace/);
	assert.deepEqual(from[1], { podSelector: { matchLabels: { "app.kubernetes.io/name": "git-proxy" } } });
	assert.deepEqual(gw.spec.ingress[0].ports, [{ protocol: "TCP", port: 8787 }]);
	// 出站恰三条：modelgw、kube-apiserver（TEST-NET 占位 CIDR）、kube-dns DNS
	assert.equal(gw.spec.egress.length, 3);
	const mgwPeer = gw.spec.egress.find((r: any) => r.to[0].podSelector)?.to[0];
	assert.deepEqual(mgwPeer, { podSelector: { matchLabels: { "app.kubernetes.io/name": "model-gateway" } } });
	const apiserver = gw.spec.egress.find((r: any) => r.to[0].ipBlock)!.to[0].ipBlock;
	assert.equal(apiserver.cidr, "198.51.100.10/32"); // K8s API 占位 CIDR（【人工】替换）
	// 主清单不得出现第二个公网/外联 ipBlock
	const allMainCidrs = policies.flatMap((np) => (JSON.stringify(np.spec).match(/"cidr":"([^"]+)"/g) ?? [])
		.map((s) => /"cidr":"([^"]+)"/.exec(s)?.[1] ?? ""));
	assert.deepEqual(allMainCidrs.sort(), ["198.51.100.10/32"]);
	// DNS 规则三处一致：只放 kube-system 内 k8s-app: kube-dns 的 53 UDP+TCP
	for (const np of policies) {
		for (const rule of np.spec.egress ?? []) {
			if (!(rule.ports ?? []).some((p: any) => Number(p.port) === 53)) continue;
			assert.deepEqual(rule.to, [{
				namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
				podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
			}], `${np.metadata.name} DNS 只放 kube-dns`);
			assert.deepEqual(rule.ports, [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }]);
		}
	}
	// modelgw/gitproxy 出站无 ipBlock（公网出站只在示例文件）
	for (const name of ["perimeter-modelgw-netpol", "perimeter-gitproxy-netpol"]) {
		const np = byName("NetworkPolicy", name)!;
		for (const rule of np.spec.egress) {
			for (const peer of rule.to) assert.ok(!("ipBlock" in peer), `${name} 不应有公网出站`);
		}
	}
});

test("egress 示例文件：三份外联策略均为 Egress-only、TEST-NET 占位、非默认 apply 形状", () => {
	assert.equal(EGRESS_EXAMPLE.length, 3);
	assertPolicySemantics(EGRESS_EXAMPLE);
	for (const np of EGRESS_EXAMPLE) {
		assert.deepEqual(np.spec.policyTypes, ["Egress"], np.metadata.name);
		assert.ok(!("ingress" in np.spec), "示例文件不得带 ingress");
		assert.equal(np.spec.egress.length, 1);
		assert.equal(np.spec.egress[0].to[0].ipBlock.ports ?? undefined, undefined);
		assert.deepEqual(np.spec.egress[0].ports, [{ protocol: "TCP", port: 443 }]);
	}
	const cidrs = EGRESS_EXAMPLE.flatMap((np) => np.spec.egress.map((r: any) => r.to[0].ipBlock.cidr)).sort();
	assert.deepEqual(cidrs, ["192.0.2.10/32", "198.51.100.20/32", "203.0.113.20/32"]);
	assert.match(readFileSync(EGRESS_EXAMPLE_PATH, "utf8"), /不默认 apply/);
});

// ── 镜像与入口 ─────────────────────────────────────────────

test("Dockerfile：基础镜像带 digest、非 root USER、npm ci --omit=dev、构建期补丁 apply+核验", () => {
	const from = DOCKERFILE.split("\n").filter((l) => l.startsWith("FROM "));
	assert.equal(from.length, 1);
	assert.match(from[0]!, /^FROM node:22-slim@sha256:[0-9a-f]{64}$/);
	assert.match(DOCKERFILE, /^USER 10001:10001$/m);
	assert.ok(!/^USER\s+(root|0)(\s|$)/m.test(DOCKERFILE), "不得以 root 运行");
	assert.ok(DOCKERFILE.includes("npm ci --omit=dev"));
	// kubectl 固定版本 + 官方 sha256（只 gateway 用，但镜像里版本必须可考）
	assert.match(DOCKERFILE, /ARG KUBECTL_VERSION=v\d+\.\d+\.\d+/);
	assert.match(DOCKERFILE, /ARG KUBECTL_SHA256_AMD64=[0-9a-f]{64}/);
	assert.match(DOCKERFILE, /ARG KUBECTL_SHA256_ARM64=[0-9a-f]{64}/);
	// W12-r1：vendor 复制后必须经既有补丁 API 应用并以 verifyPiEnvPatchInstalled 同口径核验
	assert.ok(/COPY vendor\//.test(DOCKERFILE.split("pi-env-patch.ts apply")[0]!), "必须先 COPY vendor 再 apply");
	assert.match(DOCKERFILE, /node scripts\/pi-env-patch\.ts apply/);
	assert.match(DOCKERFILE, /verifyPiEnvPatchInstalled/);
	// W13：审计链校验 CLI 必须进镜像 —— 容器内只读根补不了文件；W14-r1 起镜像删除 npm
	// 工具链，核对入口为 node scripts/audit-verify.ts（真集群实测口径同步 k8s-e2e）
	assert.match(DOCKERFILE, /COPY scripts\/audit-verify\.ts scripts\//);
	// W15：备份/恢复 CLI 必须进镜像（K8s 下以一次性 Job 在控制面镜像内运行，
	// 容器内只读根补不了文件，缺了备份 Job 直接 Cannot find module）
	assert.match(DOCKERFILE, /COPY scripts\/backup\.ts scripts\//);
	assert.match(DOCKERFILE, /COPY scripts\/backup-common\.ts scripts\//);
	assert.match(DOCKERFILE, /COPY scripts\/restore\.ts scripts\//);
	// W14-r1：最终镜像删除 npm 工具链（运行期入口全是 node，npm 仅构建期使用）
	assert.match(DOCKERFILE, /rm -rf .*\/usr\/local\/lib\/node_modules\/npm/);
	const dockerignore = readFileSync(join(REPO, ".dockerignore"), "utf8");
	assert.ok(dockerignore.includes("!scripts/pi-env-patch.ts"), "构建上下文必须含补丁脚本");
	assert.ok(dockerignore.includes("!scripts/backup.ts"), "构建上下文必须含备份 CLI");
	assert.ok(dockerignore.includes("!scripts/backup-common.ts"), "构建上下文必须含备份共用工具");
	assert.ok(dockerignore.includes("!scripts/restore.ts"), "构建上下文必须含恢复 CLI");
});

test("entrypoint 只认三个角色，gateway 引导 kubeconfig 走 tokenFile 引用（不落凭据副本）", () => {
	const entry = readFileSync(join(REPO, "deploy", "entrypoint.sh"), "utf8");
	assert.match(entry, /gateway\)\s*$/m);
	assert.match(entry, /modelgw\)\s*exec node \/opt\/perimeter\/src\/modelgw\/server\.ts/m);
	assert.match(entry, /gitproxy\)\s*exec node \/opt\/perimeter\/src\/gitproxy\/server\.ts/m);
	assert.match(entry, /tokenFile: \$sa\/token/);
	assert.ok(!/token:\s+\S/.test(entry), "kubeconfig 引导不得内联 token 值");
});

test("PVC 只给三个有状态件：gateway 状态、modelgw 账本、gitproxy 审计", () => {
	assert.deepEqual(
		byKind("PersistentVolumeClaim").map((p) => p.metadata.name).sort(),
		["perimeter-gateway-state", "perimeter-gitproxy-audit", "perimeter-modelgw-ledger"],
	);
});

test("生产口径：三个 Deployment 都是 production 模式", () => {
	for (const [i, spec] of podSpecs.entries()) {
		const mode = (containers[i].env as any[]).find((e) => e.name === "PERIMETER_MODE")!;
		assert.equal(mode.value, "production", podLabelOf(i));
	}
});

// ── 进程级测试（真实入口进程；正控/负控/同卷重启）──────────
// 边界：kubectl 后端只验证「启动到 listen」与渲染产物，不连真实集群（external_blocked）。

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as net.AddressInfo).port;
			srv.close(() => resolve(port));
		});
	});
}

/** http.get 带 Host 覆盖（fetch 禁改 Host，入口校验语义必须用真实 header 验） */
function requestRaw(port: number, path: string, host: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.get({ host: "127.0.0.1", port, path, headers: { host, ...headers } }, (res) => {
			let body = "";
			res.on("data", (c) => (body += c));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
		});
		req.once("error", reject);
		req.setTimeout(5000, () => { req.destroy(new Error("timeout")); });
	});
}

interface RunningEntry {
	port: number;
	child: import("node:child_process").ChildProcess;
	exited: Promise<{ code: number | null; signal: string | null }>;
	stdout: () => string;
	stderr: () => string;
}

function startEntry(relScript: string, env: Record<string, string>): RunningEntry {
	const child = spawn(process.execPath, [join(REPO, relScript)], {
		cwd: REPO,
		env: { ...process.env, ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const out: string[] = [];
	const err: string[] = [];
	child.stdout!.on("data", (c) => out.push(String(c)));
	child.stderr!.on("data", (c) => err.push(String(c)));
	const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
	return { port: Number(env.PORT), child, exited, stdout: () => out.join(""), stderr: () => err.join("") };
}

async function waitReady(port: number, path: string, host: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			const res = await requestRaw(port, path, host);
			if (res.status === 200) return;
		} catch { /* 未监听，继续等 */ }
		if (Date.now() > deadline) throw new Error(`入口未就绪 port=${port} ${path}`);
		await new Promise((r) => setTimeout(r, 200));
	}
}

function sigterm(entry: RunningEntry): Promise<{ code: number | null; signal: string | null }> {
	entry.child.kill("SIGTERM");
	return entry.exited;
}

test("漏配 PERIMETER_SANDBOX_RUNTIME_CLASS 时渲染的 Pod 仍保留模板 gvisor（不转 null；仅非空值覆盖）", () => {
	const base = {
		podTemplate: "perimeter-sandbox-{session}",
		namespace: "w12-render",
		templatePath: join(REPO, "deploy", "sandbox.yaml"),
		image: `registry.invalid/customer@sha256:${"0".repeat(64)}`,
	};
	const ctx = { sessionId: "w12render01", workspace: "/tmp/w12render", extensionPath: "", policyFile: join(REPO, "config", "policy.yaml"), env: { PERIMETER_REPO: "team-app", PERIMETER_TEAM: "team" } } as any;
	// 漏配（启动块传 undefined）：runtimeClassName 保留模板默认 gvisor，不得被删
	const unset = new KubectlBackend({ ...base, runtimeClass: undefined });
	assert.match(unset.provisionPlan(ctx)!.manifest, /runtimeClassName: gvisor/);
	// 非空值才显式覆盖
	const override = new KubectlBackend({ ...base, runtimeClass: "gvisor-custom" });
	assert.match(override.provisionPlan(ctx)!.manifest, /runtimeClassName: gvisor-custom/);
	// 无 image/namespace 时构造期拒绝（fail-closed 仍在）
	assert.throws(() => new KubectlBackend({ ...base, image: undefined as any }).provisionPlan(ctx), /必须同时给 image/);
});

test("gateway production 全配置正控：启动到 listen、registry Host 语义、SIGTERM 有界退出", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-gwprod-"));
	const port = await freePort();
	const env: Record<string, string> = {
		PERIMETER_MODE: "production",
		PORT: String(port),
		HOST: "127.0.0.1",
		PERIMETER_AUDIT_FILE: join(dir, "audit", "gateway.jsonl"),
		PERIMETER_WORKSPACES: join(dir, "workspaces"),
		PERIMETER_ALLOWED_HOSTS: `127.0.0.1:${port}`,
		PERIMETER_ALLOWED_ORIGINS: "https://gw.example.invalid",
		PERIMETER_GROUP_SCOPES: '{"dep":{"repo":"team-app","team":"team"}}',
		PERIMETER_OIDC_ISSUER: "https://idp.example.invalid",
		PERIMETER_OIDC_AUDIENCE: "perimeter",
		PERIMETER_OIDC_JWKS_URL: "https://idp.example.invalid/jwks.json",
		PERIMETER_INTERNAL_HOSTS: `perimeter-gateway:${port}`,
		PERIMETER_MODEL_GATEWAY_URL: "http://127.0.0.1:9/v1",
		PERIMETER_MODEL: "default",
		PERIMETER_MODEL_PROXY_TOKEN: "model-proxy-token-w12",
		PERIMETER_MODEL_SCOPED_KEY: "a".repeat(64),
		PERIMETER_EXEC_BACKEND: "kubectl",
		PERIMETER_EXEC_NAMESPACE: "w12-smoke",
		PERIMETER_SANDBOX_IMAGE: `registry.invalid/customer@sha256:${"0".repeat(64)}`,
		PERIMETER_GIT_PROXY_URL: "http://git-proxy:8080",
		PERIMETER_SCM_HOSTS: "git.internal",
		PERIMETER_GIT_GRANT_MASTER_KEY: "b".repeat(64),
		PERIMETER_GIT_REGISTRY_INTERNAL_TOKEN: "git-registry-internal-token-w12",
		PERIMETER_GIT_WRITE_REFS: '["refs/heads/*"]',
		PERIMETER_REPO_URL: "https://git.internal/org/app.git",
		PERIMETER_GIT_REPOS: '[{"name":"git.internal/org/app.git"}]',
	};
	const gw = startEntry("src/gateway/server.ts", env);
	try {
		await waitReady(port, "/livez", `127.0.0.1:${port}`);
		assert.equal((await requestRaw(port, "/readyz", `127.0.0.1:${port}`)).status, 200);
		// registry 端点：内部 Host + 正确 token → 200 且是 RegistrySnapshot 形状
		const reg = await requestRaw(port, "/internal/git/registry", `perimeter-gateway:${port}`, { authorization: "Bearer git-registry-internal-token-w12" });
		assert.equal(reg.status, 200);
		const snap = JSON.parse(reg.body) as { epoch: string; activeSessions: Record<string, unknown>; revokedJtis: string[] };
		assert.equal(typeof snap.epoch, "string");
		assert.deepEqual(snap.revokedJtis, []);
		// 内部 Host 只对 /internal/ 生效：打 /livez 必须 421
		assert.equal((await requestRaw(port, "/livez", `perimeter-gateway:${port}`)).status, 421);
		// 外部名单之外的 Host：421
		assert.equal((await requestRaw(port, "/livez", "evil.example:1234")).status, 421);
		// registry 端点鉴权：坏 token 401
		assert.equal((await requestRaw(port, "/internal/git/registry", `perimeter-gateway:${port}`, { authorization: "Bearer wrong" })).status, 401);
	} finally {
		const done = await sigterm(gw);
		assert.equal(done.code, 0, `SIGTERM 应有序退出（stderr: ${gw.stderr().slice(-400)}）`);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gateway production 负控：EXEC_BACKEND 非法 / gitGrants 三件套残缺 / repoUrl 组合不满足 → 拒绝启动", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-gwneg-"));
	const port = await freePort();
	const base: Record<string, string> = {
		PERIMETER_MODE: "production",
		PORT: String(port),
		HOST: "127.0.0.1",
		PERIMETER_AUDIT_FILE: join(dir, "audit.jsonl"),
		PERIMETER_WORKSPACES: join(dir, "workspaces"),
		PERIMETER_ALLOWED_HOSTS: `127.0.0.1:${port}`,
		PERIMETER_ALLOWED_ORIGINS: "https://gw.example.invalid",
		PERIMETER_GROUP_SCOPES: '{"dep":{"repo":"team-app","team":"team"}}',
		PERIMETER_OIDC_ISSUER: "https://idp.example.invalid",
		PERIMETER_OIDC_AUDIENCE: "perimeter",
		PERIMETER_OIDC_JWKS_URL: "https://idp.example.invalid/jwks.json",
		PERIMETER_EXEC_BACKEND: "kubectl",
		PERIMETER_EXEC_NAMESPACE: "w12-smoke",
		PERIMETER_SANDBOX_IMAGE: `registry.invalid/customer@sha256:${"0".repeat(64)}`,
	};
	const expectFail = async (env: Record<string, string>, pattern: RegExp) => {
		const proc = startEntry("src/gateway/server.ts", env);
		const done = await Promise.race([proc.exited, new Promise((_, rej) => setTimeout(() => rej(new Error("负控进程未退出")), 20_000))]) as { code: number | null };
		assert.notEqual(done.code, 0, `应 fail-closed（stdout: ${proc.stdout()}）`);
		assert.match(proc.stderr(), pattern);
	};
	try {
		await expectFail({ ...base, PERIMETER_EXEC_BACKEND: "bogus" }, /PERIMETER_EXEC_BACKEND 只支持 kubectl/);
		await expectFail({ ...base, PERIMETER_EXEC_BACKEND: "docker" }, /docker 后端没有 env 接线/);
		// gitGrants 三件套残缺（只有 masterKey）
		await expectFail({ ...base, PERIMETER_GIT_GRANT_MASTER_KEY: "b".repeat(64) }, /三件一起配置/);
		// gitGrants 齐 + git 代理，但缺 PERIMETER_REPO_URL
		await expectFail({
			...base,
			PERIMETER_GIT_GRANT_MASTER_KEY: "b".repeat(64),
			PERIMETER_GIT_REGISTRY_INTERNAL_TOKEN: "git-registry-internal-token-w12",
			PERIMETER_GIT_WRITE_REFS: '["refs/heads/*"]',
			PERIMETER_GIT_PROXY_URL: "http://git-proxy:8080",
			PERIMETER_SCM_HOSTS: "git.internal",
		}, /必须同时配置 PERIMETER_REPO_URL/);
		// repoUrl 未在 GIT_REPOS 登记
		await expectFail({
			...base,
			PERIMETER_GIT_GRANT_MASTER_KEY: "b".repeat(64),
			PERIMETER_GIT_REGISTRY_INTERNAL_TOKEN: "git-registry-internal-token-w12",
			PERIMETER_GIT_WRITE_REFS: '["refs/heads/*"]',
			PERIMETER_GIT_PROXY_URL: "http://git-proxy:8080",
			PERIMETER_SCM_HOSTS: "git.internal",
			PERIMETER_REPO_URL: "https://git.internal/other/repo.git",
			PERIMETER_GIT_REPOS: '[{"name":"git.internal/org/app.git"}]',
		}, /PERIMETER_GIT_REPOS 登记/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gitproxy production 进程 + 真实网关 registry 轮询：就绪、存活跨多轮 poll、SIGTERM 释放审计锁", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-gpxprod-"));
	const gwPort = await freePort();
	const gpxPort = await freePort();
	const gwEnv: Record<string, string> = {
		PERIMETER_MODE: "production",
		PORT: String(gwPort),
		HOST: "127.0.0.1",
		PERIMETER_AUDIT_FILE: join(dir, "audit", "gateway.jsonl"),
		PERIMETER_WORKSPACES: join(dir, "workspaces"),
		PERIMETER_ALLOWED_HOSTS: `127.0.0.1:${gwPort}`,
		PERIMETER_ALLOWED_ORIGINS: "https://gw.example.invalid",
		PERIMETER_GROUP_SCOPES: '{"dep":{"repo":"team-app","team":"team"}}',
		PERIMETER_OIDC_ISSUER: "https://idp.example.invalid",
		PERIMETER_OIDC_AUDIENCE: "perimeter",
		PERIMETER_OIDC_JWKS_URL: "https://idp.example.invalid/jwks.json",
		PERIMETER_INTERNAL_HOSTS: `127.0.0.1:${gwPort}`,
		PERIMETER_MODEL_GATEWAY_URL: "http://127.0.0.1:9/v1",
		PERIMETER_MODEL_PROXY_TOKEN: "model-proxy-token-w12",
		PERIMETER_MODEL_SCOPED_KEY: "a".repeat(64),
		PERIMETER_EXEC_BACKEND: "kubectl",
		PERIMETER_EXEC_NAMESPACE: "w12-smoke",
		PERIMETER_SANDBOX_IMAGE: `registry.invalid/customer@sha256:${"0".repeat(64)}`,
		PERIMETER_GIT_PROXY_URL: "http://git-proxy:8080",
		PERIMETER_SCM_HOSTS: "git.internal",
		PERIMETER_GIT_GRANT_MASTER_KEY: "b".repeat(64),
		PERIMETER_GIT_REGISTRY_INTERNAL_TOKEN: "git-registry-internal-token-w12",
		PERIMETER_GIT_WRITE_REFS: '["refs/heads/*"]',
		PERIMETER_REPO_URL: "https://git.internal/org/app.git",
		PERIMETER_GIT_REPOS: '[{"name":"git.internal/org/app.git"}]',
	};
	const gpxAudit = join(dir, "audit", "gitproxy.jsonl");
	const gpx = startEntry("src/gitproxy/server.ts", {
		PERIMETER_MODE: "production",
		PORT: String(gpxPort),
		HOST: "127.0.0.1",
		PERIMETER_GITPROXY_MASTER_KEY: "b".repeat(64),
		PERIMETER_GITPROXY_REPOS: '[{"name":"git.internal/org/app.git","upstream":"https://git.internal/org/app.git","token":"upstream-token-w12"}]',
		PERIMETER_GITPROXY_REGISTRY_URL: `http://127.0.0.1:${gwPort}/internal/git/registry`,
		PERIMETER_GITPROXY_REGISTRY_TOKEN: "git-registry-internal-token-w12",
		PERIMETER_GITPROXY_REGISTRY_POLL_MS: "250",
		PERIMETER_GITPROXY_POLICY_FILE: join(REPO, "config/policy.yaml"),
		PERIMETER_GITPROXY_AUDIT_FILE: gpxAudit,
	});
	const gw = startEntry("src/gateway/server.ts", gwEnv);
	try {
		await waitReady(gwPort, "/livez", `127.0.0.1:${gwPort}`);
		await waitReady(gpxPort, "/healthz", "127.0.0.1");
		// 跨 ≥3 轮 poll（250ms）进程仍活着且健康：registry 拉取失败不会致命（沿用旧快照），
		// 拉取成功的协议语义已在上方由网关侧 200+RegistrySnapshot 形状独立证明
		await new Promise((r) => setTimeout(r, 1000));
		assert.equal(gpx.child.exitCode, null, `gitproxy 应存活（stderr: ${gpx.stderr().slice(-300)}）`);
		assert.equal((await requestRaw(gpxPort, "/healthz", "127.0.0.1")).status, 200);
	} finally {
		const gpxDone = await sigterm(gpx);
		assert.equal(gpxDone.code, 0, `gitproxy SIGTERM 应有序退出（stderr: ${gpx.stderr().slice(-300)}）`);
		// W12-r2：锁释放的证明不再是锁文件被删（文件保留复用），而是同卷重启立即可取
		const gpx2 = startEntry("src/gitproxy/server.ts", {
			PERIMETER_MODE: "production",
			PORT: String(gpxPort),
			HOST: "127.0.0.1",
			PERIMETER_GITPROXY_MASTER_KEY: "b".repeat(64),
			PERIMETER_GITPROXY_REPOS: '[{"name":"git.internal/org/app.git","upstream":"https://git.internal/org/app.git","token":"upstream-token-w12"}]',
			PERIMETER_GITPROXY_REGISTRY_URL: `http://127.0.0.1:${gwPort}/internal/git/registry`,
			PERIMETER_GITPROXY_REGISTRY_TOKEN: "git-registry-internal-token-w12",
			PERIMETER_GITPROXY_REGISTRY_POLL_MS: "250",
			PERIMETER_GITPROXY_POLICY_FILE: join(REPO, "config/policy.yaml"),
			PERIMETER_GITPROXY_AUDIT_FILE: gpxAudit,
		});
		await waitReady(gpxPort, "/healthz", "127.0.0.1");
		const gpx2Done = await sigterm(gpx2);
		assert.equal(gpx2Done.code, 0);
		const gwDone = await sigterm(gw);
		assert.equal(gwDone.code, 0);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("modelgw 同卷停止→重启成功；SIGKILL 崩溃后内核释放锁，重启无需人工清理", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-mgw-"));
	const port = await freePort();
	const auditFile = join(dir, "audit", "modelgw.jsonl");
	const env = (): Record<string, string> => ({
		PERIMETER_MODE: "demo",
		PORT: String(port),
		HOST: "127.0.0.1",
		PERIMETER_MODELGW_TOKEN: "modelgw-token-w12",
		PERIMETER_MODELGW_UPSTREAMS: '[{"id":"smoke","baseUrl":"http://127.0.0.1:9/v1","apiKey":"upstream-key-w12"}]',
		PERIMETER_MODELGW_EGRESS_ALLOWLIST: "127.0.0.1",
		PERIMETER_MODELGW_AUDIT_FILE: auditFile,
	});
	try {
		// ① 正常停止
		const first = startEntry("src/modelgw/server.ts", env());
		await waitReady(port, "/healthz", "127.0.0.1");
		const firstDone = await sigterm(first);
		assert.equal(firstDone.code, 0);
		// ② 同卷重启成功（正常停止已释放内核锁；锁文件保留复用）
		const second = startEntry("src/modelgw/server.ts", env());
		await waitReady(port, "/healthz", "127.0.0.1");
		// ③ SIGKILL 模拟 OOM/容器崩溃：锁文件残留（崩溃不删文件）
		second.child.kill("SIGKILL");
		const killed = await second.exited;
		assert.equal(killed.signal, "SIGKILL");
		assert.equal(existsSync(`${auditFile}.lock.sqlite`), true, "崩溃残留锁文件（前置事实）");
		// ④ W12-r2：锁由内核持有、进程死亡自动释放 —— 崩溃后重启直接成功，无需人工解锁
		//（容器同 Pod 重启 hostname/PID 不变也不再误判：判定与 pid/hostname 推断无关）
		const third = startEntry("src/modelgw/server.ts", env());
		await waitReady(port, "/healthz", "127.0.0.1");
		const thirdDone = await sigterm(third);
		assert.equal(thirdDone.code, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("audit-verify CLI 进程级：通过 0 / 篡改 1 / 带 expected-head 截尾 1 / 参数错误 2", async () => {
	const run = (args: string[]): Promise<{ code: number; out: string; json: string }> =>
		new Promise((resolve) => {
			const c = spawn(process.execPath, [join(REPO, "scripts", "audit-verify.ts"), ...args], { cwd: REPO, stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			// 结果只在 stdout；stderr 可能有 Node 自己的警告，只用于失败时的说明
			let json = "";
			c.stdout!.on("data", (d) => { out += d; json += d; });
			c.stderr!.on("data", (d) => (out += d));
			c.once("close", (code) => resolve({ code: code ?? -1, out, json }));
		});
	const newAudit = (entries: number): { file: string; head: string } => {
		const dir = mkdtempSync(join(tmpdir(), "w12-auditcli-"));
		const file = join(dir, "audit.jsonl");
		const log = AuditLog.open(file);
		for (let i = 0; i < entries; i++) log.append({ kind: "prompt", sessionId: "s", actor: "alice", summary: `条目 ${i}` });
		const head = log.head;
		log.close();
		return { file, head };
	};
	// 通过 → 0
	const good = newAudit(2);
	const ok = await run(["--file", good.file]);
	assert.equal(ok.code, 0, ok.out);
	assert.equal(JSON.parse(ok.json).ok, true);
	// 参数错误 → 2（重复 flag / 游离参数 / 缺值 / 未知 flag / 空 argv）
	assert.equal((await run(["--file", good.file, "--file", good.file])).code, 2);
	assert.equal((await run(["--file", good.file, "stray-positional"])).code, 2);
	assert.equal((await run(["--expected-head"])).code, 2);
	assert.equal((await run(["--file", good.file, "--bogus", "x"])).code, 2);
	assert.equal((await run([])).code, 2);
	// 篡改中间条目 → 1
	const tampered = newAudit(2);
	{
		const lines = readFileSync(tampered.file, "utf8").split("\n");
		const entry = JSON.parse(lines[1]!) as { summary: string };
		entry.summary = "被改动的摘要";
		lines[1] = JSON.stringify(entry);
		writeFileSync(tampered.file, lines.join("\n"));
	}
	const t = await run(["--file", tampered.file]);
	assert.equal(t.code, 1, t.out);
	assert.equal(JSON.parse(t.json).ok, false);
	// 截尾 + 旧锚点 → 1（无锚点时截尾验不出，锚点是唯一防线）
	const trunc = newAudit(2);
	{
		const lines = readFileSync(trunc.file, "utf8").split("\n").filter(Boolean);
		writeFileSync(trunc.file, `${lines[0]}\n`);
	}
	const tr = await run(["--file", trunc.file, "--expected-head", trunc.head]);
	assert.equal(tr.code, 1, tr.out);
	const trJson = JSON.parse(tr.json) as { ok: boolean; reason: string };
	assert.equal(trJson.ok, false);
	assert.match(trJson.reason, /截断/);
});

// ── W12-r2：内核级锁 + registry 联通 + runtimeClass 入口接线（进程级）──────

const LOCK_HELPER = join(REPO, "tests", "fixtures", "hold-kernel-lock.ts");

/** 拉起持锁子进程；resolve 于 stdout 出现 HELD（已取得锁）或进程退出（取锁失败） */
function spawnHolder(lockPath: string): {
	out: Promise<string>;
	exited: Promise<{ code: number | null; signal: string | null }>;
	kill: (signal: NodeJS.Signals) => void;
	stderr: () => string;
} {
	const c = spawn(process.execPath, [LOCK_HELPER, lockPath], { stdio: ["ignore", "pipe", "pipe"] });
	let buf = "";
	let errBuf = "";
	c.stdout!.on("data", (d) => (buf += d));
	c.stderr!.on("data", (d) => (errBuf += d));
	const out = new Promise<string>((resolve) => {
		c.stdout!.on("data", () => buf.includes("HELD") && resolve(buf));
		c.once("exit", () => resolve(buf));
	});
	const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => c.once("exit", (code, signal) => resolve({ code, signal })));
	return { out, exited, kill: (s) => c.kill(s), stderr: () => errBuf };
}

test("内核锁：同进程重复打开被拒；release 后可再取（互斥判定不依赖 pid 推断）", () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-klock-"));
	try {
		const p = join(dir, "target.lock.sqlite");
		const first = acquireKernelLock(p, "测试目标");
		assert.throws(() => acquireKernelLock(p, "测试目标"), KernelLockError, "同进程重复打开必须被拒");
		first.release();
		const second = acquireKernelLock(p, "测试目标"); // 正常释放后可再取
		second.release();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("内核锁并发：两子进程同时取同一锁，至多一个持有（互斥语义）；竞争后再次启动必成功（存活）", async () => {
	// 注：互斥断言是「至多一个成功」——两个都 BUSY 也是安全方向（fail-closed），
	// 本机 macOS 对 SQLite 并发取锁的瞬时怪癖可能产生这种形态；互斥 ≠ 存活，
	// 存活由末尾「竞争清场后再次启动必成功」与「持有者 SIGKILL 后可立即取」独立保证
	//（W12-r3：不把“生产无此形态”当挡箭牌，两方都失败后的重启路径必须有测试）。
	for (let round = 0; round < 5; round++) {
		const dir = mkdtempSync(join(tmpdir(), "w12-klockrace-"));
		try {
			const p = join(dir, "target.lock.sqlite");
			const a = spawnHolder(p);
			const b = spawnHolder(p);
			const [outA, outB] = await Promise.all([a.out, b.out]);
			const winners = [outA, outB].filter((s) => s.includes("HELD"));
			assert.ok(winners.length <= 1, `第 ${round} 轮出现两个同时持锁（互斥被破坏）：A=${outA.trim().slice(0, 60)} B=${outB.trim().slice(0, 60)}`);
			if (winners.length === 1) {
				// 输家以非零退出（固定类别拒绝启动），不得静默共存
				const loser = outA.includes("HELD") ? await b.exited : await a.exited;
				assert.notEqual(loser.code, 0, "输家必须 fail-closed 非零退出");
			}
			a.kill("SIGKILL");
			b.kill("SIGKILL");
			await Promise.all([a.exited, b.exited]);
			// W12-r3：无论本轮谁赢或两方都失败，清场后再次启动必须能取得锁 ——
			// 竞争失败（含崩溃残留热 journal）不得吞掉后续实例的存活
			const c = spawnHolder(p);
			assert.match(await c.out, /HELD /, `第 ${round} 轮竞争后再次启动必须成功`);
			c.kill("SIGTERM");
			assert.equal((await c.exited).code, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("内核锁存活链：A 持锁 → B 被拒 → A 正常停止 → C 立即可取（同卷重启全链）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-klockchain-"));
	try {
		const p = join(dir, "target.lock.sqlite");
		const a = spawnHolder(p);
		assert.match(await a.out, /HELD /);
		// B（活实例在位）必须被拒、非零退出
		const b = spawnHolder(p);
		const bOut = await b.out;
		assert.ok(!bOut.includes("HELD"), "活实例在位时第二个进程不得取得锁");
		const bExit = await b.exited;
		assert.notEqual(bExit.code, 0);
		// A 正常停止（SIGTERM → release）→ C 立即可取
		a.kill("SIGTERM");
		const aExit = await a.exited;
		assert.equal(aExit.code, 0, "正常停止必须干净退出");
		const c = spawnHolder(p);
		assert.match(await c.out, /HELD /, "正常停止后同一路径必须立即可再取");
		c.kill("SIGKILL");
		await c.exited;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("内核锁：持有者 SIGKILL 后另一进程立即可取（内核释放，无需人工解锁）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-klockkill-"));
	try {
		const p = join(dir, "target.lock.sqlite");
		const holder = spawnHolder(p);
		assert.match(await holder.out, /HELD /);
		holder.kill("SIGKILL");
		const dead = await holder.exited;
		assert.equal(dead.signal, "SIGKILL");
		// 崩溃残留锁文件仍在，但锁已由内核释放：同进程立即取得
		const l = acquireKernelLock(p, "测试目标");
		assert.notEqual(l.nonce, "");
		l.release();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("backup 互斥：网关运行时拒绝（gateway_running）；停机后成功且全程持锁，结束后可立即再取", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-bklock-"));
	const port = await freePort();
	try {
		const stateRoot = `${join(dir, "workspaces")}.state`; // demo 入口的默认 stateRoot（workspaceRoot+".state"）
		const workspaceRoot = join(dir, "workspaces");
		const gw = startEntry("src/gateway/server.ts", {
			PERIMETER_MODE: "demo",
			PORT: String(port),
			HOST: "127.0.0.1",
			PERIMETER_AUDIT_FILE: join(dir, "audit.jsonl"),
			PERIMETER_WORKSPACES: workspaceRoot,
		});
		await waitReady(port, "/livez", `127.0.0.1:${port}`);
		// 运行时：stateRoot 锁被持有 → 固定类别拒绝备份
		assert.throws(
			() => runBackup({ stateRoot, workspaceRoot, out: join(dir, "out") }),
			(err: unknown) => err instanceof BackupError && err.code === "gateway_running",
		);
		const done = await sigterm(gw);
		assert.equal(done.code, 0);
		// 停机后：取得锁 → 备份成功，manifest 如实记录「备份已取得并持有锁」
		mkdirSync(workspaceRoot, { recursive: true });
		const r1 = runBackup({ stateRoot, workspaceRoot, out: join(dir, "out1") });
		assert.equal(r1.manifest.source.lockFound, "acquired");
		// 备份结束释放锁：立即再取成功（同卷重启/下一次备份不被阻塞；输出目录分开，
		// backup 只接受全新目录）
		const r2 = runBackup({ stateRoot, workspaceRoot, out: join(dir, "out2") });
		assert.equal(r2.manifest.source.lockFound, "acquired");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("modelgw production：持久账本正控（启动到就绪）；缺账本 fail-closed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-mgwprod-"));
	const port = await freePort();
	const env = (ledger: boolean): Record<string, string> => ({
		PERIMETER_MODE: "production",
		PORT: String(port),
		HOST: "127.0.0.1",
		PERIMETER_MODELGW_TOKEN: "modelgw-token-w12",
		PERIMETER_MODELGW_UPSTREAMS: '[{"id":"smoke","baseUrl":"http://127.0.0.1:9/v1","apiKey":"upstream-key-w12"}]',
		PERIMETER_MODELGW_EGRESS_ALLOWLIST: "127.0.0.1",
		PERIMETER_MODELGW_AUDIT_FILE: join(dir, "audit", "modelgw.jsonl"),
		...(ledger ? { PERIMETER_MODELGW_LEDGER_FILE: join(dir, "ledger", "budget.sqlite") } : {}),
	});
	try {
		// 缺持久账本 → 构造期拒绝（无账本的「严格预算」是假的）
		const neg = startEntry("src/modelgw/server.ts", env(false));
		const negDone = await Promise.race([neg.exited, new Promise((_, rej) => setTimeout(() => rej(new Error("负控进程未退出")), 20_000))]) as { code: number | null };
		assert.notEqual(negDone.code, 0, "缺 PERIMETER_MODELGW_LEDGER_FILE 必须 fail-closed");
		assert.match(neg.stderr(), /PERIMETER_MODELGW_LEDGER_FILE/);
		// W12-r2：先校验全部必需配置后取审计锁 —— 配置错误不得先造出锁持有者
		assert.equal(existsSync(join(dir, "audit", "modelgw.jsonl.lock.sqlite")), false, "配置错误不得留下审计锁文件（fail-closed 不占锁）");
		// 持久账本正控：启动到就绪
		const ok = startEntry("src/modelgw/server.ts", env(true));
		await waitReady(port, "/healthz", "127.0.0.1");
		const done = await sigterm(ok);
		assert.equal(done.code, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gitproxy production 负控：缺 registry / 非法 pollMs → 拒绝启动", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-gpxneg-"));
	const port = await freePort();
	const base = (registry: Record<string, string>): Record<string, string> => ({
		PERIMETER_MODE: "production",
		PORT: String(port),
		HOST: "127.0.0.1",
		PERIMETER_GITPROXY_MASTER_KEY: "b".repeat(64),
		PERIMETER_GITPROXY_REPOS: '[{"name":"git.internal/org/app.git","upstream":"https://git.internal/org/app.git","token":"upstream-token-w12"}]',
		PERIMETER_GITPROXY_AUDIT_FILE: join(dir, "audit", "gitproxy.jsonl"),
		...registry,
	});
	const expectFail = async (env: Record<string, string>, pattern: RegExp) => {
		const proc = startEntry("src/gitproxy/server.ts", env);
		const done = await Promise.race([proc.exited, new Promise((_, rej) => setTimeout(() => rej(new Error("负控进程未退出")), 20_000))]) as { code: number | null };
		assert.notEqual(done.code, 0, `应 fail-closed（stdout: ${proc.stdout()}）`);
		assert.match(proc.stderr(), pattern);
	};
	try {
		await expectFail(base({}), /PERIMETER_GITPROXY_REGISTRY_URL/);
		await expectFail(base({ PERIMETER_GITPROXY_REGISTRY_URL: "http://127.0.0.1:9/internal/git/registry", PERIMETER_GITPROXY_REGISTRY_TOKEN: "git-registry-internal-token-w12", PERIMETER_GITPROXY_REGISTRY_POLL_MS: "0" }), /pollMs/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ── production 端到端：registry 快照驱动的授权差异 + runtimeClass 入口接线 ──

const exec = promisify(execFile);

/** 子进程端口回读（fixtures 以首行 JSON {port} 自报） */
function waitPort(proc: ChildProcess, what: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what} 启动超时`)), 10_000);
		proc.stdout!.once("data", (d) => {
			clearTimeout(timer);
			try {
				resolve(JSON.parse(d.toString()).port);
			} catch (e) {
				reject(new Error(`${what} 未报告端口：${String(e)}`));
			}
		});
	});
}

/** 任意方法 + 显式 Host 的本机请求（POST /auth/session 等带 Host 校验的入口用） */
function requestFull(method: string, port: number, path: string, host: string, headers: Record<string, string>): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, path, method, headers: { host, ...headers } }, (res) => {
			let body = "";
			res.on("data", (c) => (body += c));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
		});
		req.once("error", reject);
		req.setTimeout(5000, () => { req.destroy(new Error("timeout")); });
		req.end();
	});
}

/** 轮询审计文件直到谓词命中（entry.kind/summary），deadline 内不命中即抛 */
async function waitForAudit(file: string, pred: (e: { kind: string; summary: string; verdict?: string }) => boolean, what: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	const seen: string[] = [];
	for (;;) {
		if (existsSync(file)) {
			for await (const e of AuditLog.replay(file)) {
				if (pred(e)) return;
				seen.push(`${e.verdict ?? ""}${e.summary.slice(0, 60)}`);
			}
		}
		if (Date.now() > deadline) throw new Error(`${what} 超时；已见：${seen.slice(-10).join(" | ")}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}

test("production 端到端：registry 快照驱动 gitproxy 授权差异；漏配 runtimeClass 时实际提交的 Pod manifest 仍含 gvisor；内外 Host 边界", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-e2e-"));
	const gwPort = await freePort();
	const gpxPort = await freePort();
	const gpxBadPort = await freePort();
	const MASTER_KEY = "c".repeat(64); // utf8 64 字节；gateway/gitproxy/签发侧三方同源
	const INTERNAL_TOKEN = "git-registry-internal-token-w12";
	const UPSTREAM_TOKEN = "upstream-git-token-never-leaves-proxy";
	const UPSTREAM_AUTH = `Basic ${Buffer.from(`x-access-token:${UPSTREAM_TOKEN}`).toString("base64")}`;
	const PRESET_SESSION = "w12reg01";
	const scm = spawn(process.execPath, [join(REPO, "tests", "fixtures", "git-http-server.mjs"), join(dir, "scm"), UPSTREAM_AUTH], { stdio: ["ignore", "pipe", "inherit"] });
	let jwksServer: http.Server | undefined;
	const entries: RunningEntry[] = [];
	try {
		// ① 上游裸仓：一次种子提交（真实 git smart http 上游）
		const seed = join(dir, "seed");
		mkdirSync(seed, { recursive: true });
		const gitEnv = { PATH: process.env.PATH ?? "", HOME: seed, GIT_AUTHOR_NAME: "seed", GIT_AUTHOR_EMAIL: "seed@s", GIT_COMMITTER_NAME: "seed", GIT_COMMITTER_EMAIL: "seed@s", GIT_TERMINAL_PROMPT: "0" };
		await exec("git", ["init", "-q", "-b", "main"], { cwd: seed, env: gitEnv });
		writeFileSync(join(seed, "README.md"), "w12 r2 upstream seed\n");
		await exec("git", ["add", "."], { cwd: seed, env: gitEnv });
		await exec("git", ["commit", "-qm", "seed"], { cwd: seed, env: gitEnv });
		await exec("git", ["init", "-q", "--bare", join(dir, "scm", "app.git")], { cwd: seed, env: gitEnv });
		await exec("git", ["remote", "add", "origin", join(dir, "scm", "app.git")], { cwd: seed, env: gitEnv });
		await exec("git", ["push", "-q", "origin", "main"], { cwd: seed, env: gitEnv });
		const scmPort = await waitPort(scm, "git 上游");

		// ② mock JWKS：https + 自签证书（入口强制 https JWKS，不提供 http 放宽；
		// 子进程用 NODE_EXTRA_CA_CERTS 信任本地 CA —— 标准 Node 机制，不改生产代码）
		const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const kid = "w12-r2-test";
		const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid, alg: "RS256", use: "sig" };
		await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "2", "-nodes", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
		jwksServer = https.createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, (_req, res) => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] })); });
		await new Promise<void>((r) => jwksServer!.listen(0, "127.0.0.1", r));
		const jwksPort = (jwksServer.address() as net.AddressInfo).port;
		const signJwt = (payload: Record<string, unknown>): string => {
			const h = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
			const c = Buffer.from(JSON.stringify(payload)).toString("base64url");
			const signer = createSign("sha256");
			signer.update(`${h}.${c}`);
			return `${h}.${c}.${signer.sign(privateKey).toString("base64url")}`;
		};

		// ③ 假 kubectl：记录 argv，create -f 的 manifest 落盘；全部 exit 0
		const recordDir = join(dir, "kubectl-record");
		mkdirSync(recordDir, { recursive: true });
		const fakeBin = join(dir, "bin");
		mkdirSync(fakeBin, { recursive: true });
		writeFileSync(join(fakeBin, "kubectl"), [
			"#!/bin/sh",
			`printf '%s\\n' \"$*\" >> \"${recordDir}/argv.log\"`,
			`prev=\"\"; for a in \"$@\"; do`,
			`  if [ \"$prev\" = \"-f\" ] && [ -f \"$a\" ] && grep -q '^kind: Pod' \"$a\"; then cp \"$a\" \"${recordDir}/pod-$$.yaml\"; fi`,
			`  prev=\"$a\";`,
			"done",
			// W16：workspace PVC ensure 会先 get pvc —— 假集群里按 NotFound 响应（走新建路径）；
			// create -f 的落盘只收 Pod manifest（W16 起会先 create PVC）
			`case "$*" in *"get pvc"*) echo 'Error from server (NotFound): persistentvolumeclaims "fake" not found' >&2; exit 1 ;; esac`,
			// W13-r1：clone 流形 prepare 会轮询 repo-clone init 状态；首轮回 running（可投递
			// 凭据），之后回 done（clone 链完成）—— 让流程像真实集群一样快速推进，fail-fast
			// 轮询不拖满预算（否则 SIGTERM 也无法在测试时限内有序退出）
			`case "$*" in *"jsonpath={.status.initContainerStatuses}"*)`,
			`  n=$(cat "${recordDir}/init-poll" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${recordDir}/init-poll";`,
			`  if [ "$n" -gt 1 ]; then echo '[{"name":"repo-clone","state":{"terminated":{"exitCode":0,"reason":"Completed"}}}]'; else echo '[{"name":"repo-clone","state":{"running":{"startedAt":"now"}}}]'; fi ;; esac`,
			"exit 0",
		].join("\n"));
		chmodSync(join(fakeBin, "kubectl"), 0o755);

		// ④ 预置 git grant 登记：网关启动恢复 → /internal/git/registry 快照含该会话
		const stateRoot = `${join(dir, "workspaces")}.state`;
		mkdirSync(stateRoot, { recursive: true });
		writeFileSync(join(stateRoot, "git-grants-registry.json"), JSON.stringify({
			epoch: "preset",
			active: [[PRESET_SESSION, { sessionId: PRESET_SESSION, principal: "preset-principal", tenant: "team", repo: "git.internal/app.git", aclVersion: 1, jtis: [], maxExpAt: null, currentExpAt: null }]],
			revoked: [],
		}));

		// ⑤ 三入口进程：gateway（production，漏配 RUNTIME_CLASS，PATH 前置假 kubectl）+ gitproxy ×2
		const gpxRepos = JSON.stringify([{ name: "git.internal/app.git", upstream: `http://127.0.0.1:${scmPort}/app.git`, username: "x-access-token", token: UPSTREAM_TOKEN }]);
		const gpxBase = {
			PERIMETER_MODE: "production",
			HOST: "127.0.0.1",
			PERIMETER_GITPROXY_MASTER_KEY: MASTER_KEY,
			PERIMETER_GITPROXY_REPOS: gpxRepos,
			PERIMETER_GITPROXY_REGISTRY_URL: `http://127.0.0.1:${gwPort}/internal/git/registry`,
			PERIMETER_GITPROXY_REGISTRY_POLL_MS: "200",
			PERIMETER_GITPROXY_POLICY_FILE: join(REPO, "config/policy.yaml"),
		};
		const gpxAudit = join(dir, "audit", "gitproxy.jsonl");
		const gpxBadAudit = join(dir, "audit", "gitproxy-bad.jsonl");
		const gpx = startEntry("src/gitproxy/server.ts", { ...gpxBase, PORT: String(gpxPort), PERIMETER_GITPROXY_REGISTRY_TOKEN: INTERNAL_TOKEN, PERIMETER_GITPROXY_AUDIT_FILE: gpxAudit });
		const gpxBad = startEntry("src/gitproxy/server.ts", { ...gpxBase, PORT: String(gpxBadPort), PERIMETER_GITPROXY_REGISTRY_TOKEN: "wrong-registry-token", PERIMETER_GITPROXY_AUDIT_FILE: gpxBadAudit });
		const gw = startEntry("src/gateway/server.ts", {
			PERIMETER_MODE: "production",
			PORT: String(gwPort),
			HOST: "127.0.0.1",
			PERIMETER_AUDIT_FILE: join(dir, "audit", "gateway.jsonl"),
			PERIMETER_WORKSPACES: join(dir, "workspaces"),
			// 外部名单与内部 Host 不同取值：外部路由只认 gw.test，内部 Host 仅 /internal/ 生效
			PERIMETER_ALLOWED_HOSTS: `gw.test:${gwPort}`,
			PERIMETER_ALLOWED_ORIGINS: "https://console.test",
			PERIMETER_GROUP_SCOPES: '{"dep":{"repo":"team-app","team":"team"}}',
			PERIMETER_OIDC_ISSUER: "https://idp.test",
			PERIMETER_OIDC_AUDIENCE: "perimeter",
			PERIMETER_OIDC_JWKS_URL: `https://127.0.0.1:${jwksPort}/jwks.json`,
			NODE_EXTRA_CA_CERTS: join(dir, "cert.pem"),
			PERIMETER_INTERNAL_HOSTS: `127.0.0.1:${gwPort}`,
			PERIMETER_MODEL_GATEWAY_URL: "http://127.0.0.1:9/v1",
			PERIMETER_MODEL: "default",
			PERIMETER_MODEL_PROXY_TOKEN: "model-proxy-token-w12",
			PERIMETER_MODEL_SCOPED_KEY: "a".repeat(64),
			PERIMETER_EXEC_BACKEND: "kubectl",
			PERIMETER_EXEC_NAMESPACE: "w12-e2e",
			PERIMETER_SANDBOX_IMAGE: `registry.invalid/customer@sha256:${"0".repeat(64)}`,
			// 故意漏配 PERIMETER_SANDBOX_RUNTIME_CLASS：入口必须保留模板默认 gvisor
			PERIMETER_GIT_PROXY_URL: `http://127.0.0.1:${gpxPort}`,
			PERIMETER_SCM_HOSTS: "git.internal",
			PERIMETER_GIT_GRANT_MASTER_KEY: MASTER_KEY,
			PERIMETER_GIT_REGISTRY_INTERNAL_TOKEN: INTERNAL_TOKEN,
			PERIMETER_GIT_WRITE_REFS: '["refs/heads/*"]',
			PERIMETER_REPO_URL: "https://git.internal/app.git",
			PERIMETER_GIT_REPOS: '[{"name":"git.internal/app.git"}]',
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
		});
		entries.push(gw, gpx, gpxBad);
		await waitReady(gwPort, "/livez", `gw.test:${gwPort}`);

		// 内外 Host 边界：内部 Host 打非 internal 路径 421；未知 Host 421
		assert.equal((await requestRaw(gwPort, "/livez", `127.0.0.1:${gwPort}`)).status, 421, "内部 Host 不得用于外部路由");
		assert.equal((await requestRaw(gwPort, "/livez", "evil.test:1")).status, 421);
		// registry 端点：内部 Host + 正确 token → 200；预置会话在快照里（启动恢复→registry 链路）
		const reg = await requestRaw(gwPort, "/internal/git/registry", `127.0.0.1:${gwPort}`, { authorization: `Bearer ${INTERNAL_TOKEN}` });
		assert.equal(reg.status, 200);
		const snap = JSON.parse(reg.body) as { epoch: string; activeSessions: Record<string, { principal: string; tenant: string; repo: string; aclVersion: number }>; revokedJtis: string[] };
		assert.ok(snap.activeSessions[PRESET_SESSION], "预置会话必须出现在 registry 快照");

		// 等好 gitproxy 真实拉到快照：epoch 不匹配的 probe grant 得到的 deny 摘要是
		// 「epoch 不一致」（快照在位）而非「快照缺失」（尚未拉到）
		const probeGrant = signGrant({
			v: 1, tenant: "probe", principal: "probe", session: "probe-s", repo: "git.internal/app.git",
			caps: { read: true, write: false, writeRefs: [] }, exp: Date.now() + 60_000, jti: "w12-probe",
			epoch: "probe-epoch", aclVersion: 1,
		}, MASTER_KEY, Date.now());
		// 循环发 probe 直到 deny 摘要变为「epoch 不一致」（快照已在位）；「快照缺失」说明
		// 尚未拉到（代理 spawn 早于网关，首轮 poll 落在网关监听前是正常窗口），继续发
		{
			const deadline = Date.now() + 15_000;
			let snapshotReady = false;
			for (;;) {
				const pr = await requestRaw(gpxPort, "/git.internal/app.git/info/refs?service=git-upload-pack", "127.0.0.1", { authorization: `Bearer ${probeGrant}` });
				assert.equal(pr.status, 403);
				for await (const e of AuditLog.replay(gpxAudit)) {
					if (e.verdict === "deny" && /epoch 与 registry 快照不一致/.test(e.summary)) snapshotReady = true;
				}
				if (snapshotReady) break;
				if (Date.now() > deadline) throw new Error("gitproxy 未及时拉取 registry 快照（deny 一直是快照缺失）");
				await new Promise((r) => setTimeout(r, 100));
			}
		}

		// ⑥ 授权行为差异（真实观测）：
		// ① 与 registry 快照匹配的 grant → 授权通过 → 真实转发上游（上游记录到转发）
		const entry = snap.activeSessions[PRESET_SESSION]!;
		const goodGrant = signGrant({
			v: 1, tenant: entry.tenant, principal: entry.principal, session: PRESET_SESSION, repo: entry.repo,
			caps: { read: true, write: false, writeRefs: [] }, exp: Date.now() + 60_000, jti: "w12-good",
			epoch: snap.epoch, aclVersion: entry.aclVersion,
		}, MASTER_KEY, Date.now());
		const allow = await requestRaw(gpxPort, "/git.internal/app.git/info/refs?service=git-upload-pack", "127.0.0.1", { authorization: `Bearer ${goodGrant}` });
		assert.equal(allow.status, 200, `快照匹配 grant 必须授权通过（got ${allow.status}: ${allow.body.slice(0, 120)}）`);
		const seen = await (await fetch(`http://127.0.0.1:${scmPort}/__seen`, { headers: { authorization: UPSTREAM_AUTH } })).json() as { path: string; auth: string | null }[];
		assert.ok(seen.some((s) => s.path.includes("/app.git/info/refs") && s.auth === UPSTREAM_AUTH), "上游必须收到代理转发（组织凭据，非 grant）");
		// ② 错误 registry token 的实例：拉不到快照 → 同一 grant 被以「快照缺失」拒绝
		// （先等它自己至少处理过一次请求；它的轮询会持续失败，快照恒 null）
		const missing = await requestRaw(gpxBadPort, "/git.internal/app.git/info/refs?service=git-upload-pack", "127.0.0.1", { authorization: `Bearer ${goodGrant}` });
		assert.equal(missing.status, 403);
		await waitForAudit(gpxBadAudit, (e) => e.verdict === "deny" && /快照缺失/.test(e.summary), "坏 token 实例的拒绝类别不是快照缺失");

		// ⑦ runtimeClass 入口接线：production 会话创建（漏配 RUNTIME_CLASS）触发 kubectl
		// provision；捕获实际提交的 Pod manifest，断言保留模板默认 gvisor
		const jwt = signJwt({ iss: "https://idp.test", aud: "perimeter", sub: "alice_001", exp: Math.floor(Date.now() / 1000) + 600, groups: ["dep"] });
		const sess = await requestFull("POST", gwPort, "/auth/session", `gw.test:${gwPort}`, { origin: "https://console.test", authorization: `Bearer ${jwt}` });
		assert.equal(sess.status, 204, `换 cookie 失败：${sess.body.slice(0, 120)}`);
		const cookie = (sess.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
		const csrfRes = await requestFull("GET", gwPort, "/auth/csrf", `gw.test:${gwPort}`, { cookie });
		assert.equal(csrfRes.status, 200);
		const { csrf } = JSON.parse(csrfRes.body) as { csrf: string };
		const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/?session=w12rt01`, [csrf], {
			headers: { Host: `gw.test:${gwPort}`, Origin: "https://console.test", Cookie: cookie },
		});
		await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
		{
			const deadline = Date.now() + 20_000;
			let manifest = "";
			while (Date.now() < deadline) {
				const created = readdirSync(recordDir).filter((f) => f.startsWith("pod-"));
				if (created.length > 0) { manifest = readFileSync(join(recordDir, created[0]!), "utf8"); break; }
				await new Promise((r) => setTimeout(r, 100));
			}
			assert.ok(manifest, "会话创建必须触发 kubectl create -f（假 kubectl 记录）");
			assert.match(manifest, /runtimeClassName: gvisor/, "漏配 runtimeClass 时实际提交的 Pod 必须保留模板默认 gvisor");
		}

		// 收尾：SIGTERM 全部入口（会话启动失败已自清理：假 kubectl delete exit 0）
		const gpxDone = await sigterm(gpx);
		assert.equal(gpxDone.code, 0);
		const gpxBadDone = await sigterm(gpxBad);
		assert.equal(gpxBadDone.code, 0);
		const gwDone = await sigterm(gw);
		assert.equal(gwDone.code, 0, `gateway SIGTERM 应有序退出（stderr: ${gw.stderr().slice(-400)}）`);
		ws.close();
	} finally {
		for (const e of entries) { try { e.child.kill("SIGKILL"); } catch { /* 已退出 */ } }
		scm.kill("SIGKILL");
		jwksServer?.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ── W13-r1：模板覆盖去掉 runtimeClass 的 fail-closed 门（进程级） ─────────

test("runtimeClass 开关：模板覆盖去 runtimeClass 未设开关 → 会话拒绝且不建 Pod；设开关 → 放行且有醒目告警、readyz 不受影响", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w13-rtcls-"));
	const gwPort = await freePort();
	let jwksServer: http.Server | undefined;
	const entries: import("node:child_process").ChildProcess[] = [];
	try {
		// 模板覆盖：仓库模板去 runtimeClassName 行（生产上即 PERIMETER_SANDBOX_TEMPLATE 指向它）
		const strippedTemplate = join(dir, "sandbox-stripped.yaml");
		writeFileSync(strippedTemplate, readFileSync(join(REPO, "deploy", "sandbox.yaml"), "utf8").replace(/^\s*runtimeClassName: gvisor\n/m, ""));
		assert.ok(!/^\s*runtimeClassName:/m.test(readFileSync(strippedTemplate, "utf8")), "夹具自身先自检：spec 已无 runtimeClassName 字段行");

		// mock JWKS（https + 自签 CA，子进程 NODE_EXTRA_CA_CERTS 信任）
		const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const kid = "w13-rtcls";
		const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid, alg: "RS256", use: "sig" };
		await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "2", "-nodes", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
		jwksServer = https.createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, (_req, res) => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] })); });
		await new Promise<void>((r) => jwksServer!.listen(0, "127.0.0.1", r));
		const jwksPort = (jwksServer.address() as net.AddressInfo).port;
		const signJwt = (): string => {
			const h = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
			const c = Buffer.from(JSON.stringify({ iss: "https://idp.test", aud: "perimeter", sub: "alice_001", exp: Math.floor(Date.now() / 1000) + 600, groups: ["dep"] })).toString("base64url");
			const signer = createSign("sha256");
			signer.update(`${h}.${c}`);
			return `${h}.${c}.${signer.sign(privateKey).toString("base64url")}`;
		};

		// 假 kubectl：记录 argv，create -f 的 manifest 落盘；全部 exit 0
		const fakeBin = join(dir, "bin");
		mkdirSync(fakeBin, { recursive: true });
		const makeRecorder = (recordDir: string) => {
			mkdirSync(recordDir, { recursive: true });
			writeFileSync(join(fakeBin, "kubectl"), [
				"#!/bin/sh",
				`printf '%s\\n' "$*" >> "${recordDir}/argv.log"`,
				`prev=""; for a in "$@"; do`,
				`  if [ "$prev" = "-f" ] && [ -f "$a" ] && grep -q '^kind: Pod' "$a"; then cp "$a" "${recordDir}/pod-$$.yaml"; fi`,
				`  prev="$a";`,
				"done",
				// W16：workspace PVC ensure 会先 get pvc —— 假集群里按 NotFound 响应（走新建路径）；
				// create -f 的落盘只收 Pod manifest（W16 起会先 create PVC）
				`case "$*" in *"get pvc"*) echo 'Error from server (NotFound): persistentvolumeclaims "fake" not found' >&2; exit 1 ;; esac`,
				// W13-r1：同上，repo-clone 状态轮询回 running，流程才能像真实集群一样推进
				`case "$*" in *"jsonpath={.status.initContainerStatuses}"*) echo '[{"name":"repo-clone","state":{"running":{"startedAt":"now"}}}]';; esac`,
				"exit 0",
			].join("\n"));
			chmodSync(join(fakeBin, "kubectl"), 0o755);
		};
		const baseEnv = {
			PERIMETER_MODE: "production",
			HOST: "127.0.0.1",
			PERIMETER_AUDIT_FILE: join(dir, "audit", "gateway.jsonl"),
			PERIMETER_WORKSPACES: join(dir, "workspaces"),
			PERIMETER_ALLOWED_HOSTS: `gw.test:${gwPort}`,
			PERIMETER_ALLOWED_ORIGINS: "https://console.test",
			PERIMETER_GROUP_SCOPES: '{"dep":{"repo":"team-app","team":"team"}}',
			PERIMETER_OIDC_ISSUER: "https://idp.test",
			PERIMETER_OIDC_AUDIENCE: "perimeter",
			PERIMETER_OIDC_JWKS_URL: `https://127.0.0.1:${jwksPort}/jwks.json`,
			NODE_EXTRA_CA_CERTS: join(dir, "cert.pem"),
			PERIMETER_MODEL_GATEWAY_URL: "http://127.0.0.1:9/v1",
			PERIMETER_MODEL: "default",
			PERIMETER_MODEL_PROXY_TOKEN: "m".repeat(32),
			PERIMETER_EXEC_BACKEND: "kubectl",
			PERIMETER_EXEC_NAMESPACE: "w13-rtcls",
			PERIMETER_SANDBOX_IMAGE: `registry.invalid/customer@sha256:${"0".repeat(64)}`,
			PERIMETER_SANDBOX_TEMPLATE: strippedTemplate,
		};
		const driveSession = async (sessionId: string): Promise<string[]> => {
			const jwt = signJwt();
			const sess = await requestFull("POST", gwPort, "/auth/session", `gw.test:${gwPort}`, { origin: "https://console.test", authorization: `Bearer ${jwt}` });
			assert.equal(sess.status, 204, `换 cookie 失败：${sess.body.slice(0, 120)}`);
			const cookie = (sess.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
			const { csrf } = JSON.parse((await requestFull("GET", gwPort, "/auth/csrf", `gw.test:${gwPort}`, { cookie })).body) as { csrf: string };
			const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/?session=${sessionId}`, [csrf], {
				headers: { Host: `gw.test:${gwPort}`, Origin: "https://console.test", Cookie: cookie },
			});
			await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
			const errors: string[] = [];
			const done = new Promise<string[]>((resolve) => {
				ws.on("message", (raw) => {
					const frame = JSON.parse(String(raw)) as { event?: { type?: string; message?: string } };
					if (frame.event?.type === "error" && frame.event.message) errors.push(frame.event.message);
					if (frame.event?.type === "session.ready") resolve([...errors, "__READY__"]);
				});
			});
			const raced = await Promise.race([done, new Promise<string[]>((r) => setTimeout(() => r([...errors]), 20_000))]);
			ws.close();
			return raced.filter((m) => m !== "__READY__");
		};
		const firstManifest = (recordDir: string): string => {
			const created = readdirSync(recordDir).filter((f) => f.startsWith("pod-"));
			return created.length > 0 ? readFileSync(join(recordDir, created[0]!), "utf8") : "";
		};

		// ① 未设开关：拒绝创建沙箱（固定类别），且不产生任何 kubectl create
		const recordA = join(dir, "record-a");
		makeRecorder(recordA);
		const gwA = startEntry("src/gateway/server.ts", { ...baseEnv, PORT: String(gwPort), PATH: `${fakeBin}:${process.env.PATH ?? ""}` });
		entries.push(gwA.child);
		await waitReady(gwPort, "/livez", `gw.test:${gwPort}`);
		const errsA = await driveSession("w13rt-a");
		assert.ok(errsA.some((m) => /拒绝创建沙箱.*runtimeClassName/.test(m)), `必须固定类别拒绝（实际：${JSON.stringify(errsA)}）`);
		assert.equal(firstManifest(recordA), "", "拒绝路径不得产生任何 kubectl create 的 Pod manifest");
		const sigA = await sigterm(gwA);
		assert.equal(sigA.code, 0, `gateway A SIGTERM 应有序退出（stderr: ${gwA.stderr().slice(-400)}）`);

		// ② 设开关：放行 + 启动期醒目告警 + 实际提交的 manifest 仍无 runtimeClassName + readyz 200
		const recordB = join(dir, "record-b");
		makeRecorder(recordB);
		const gwB = startEntry("src/gateway/server.ts", {
			...baseEnv, PORT: String(gwPort), PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS: "1",
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
		});
		entries.push(gwB.child);
		await waitReady(gwPort, "/livez", `gw.test:${gwPort}`);
		assert.match(gwB.stderr(), /PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1/, "启动告警必须点名开关");
		assert.match(gwB.stderr(), /没有内核级隔离/, "告警必须写明后果（醒目）");
		assert.equal((await requestRaw(gwPort, "/readyz", `gw.test:${gwPort}`)).status, 200, "readyz 不受开关影响");
		const errsB = await driveSession("w13rt-b");
		assert.ok(!errsB.some((m) => /拒绝创建沙箱/.test(m)), `开关放行后不得拒绝（实际：${JSON.stringify(errsB)}）`);
		const deadline = Date.now() + 20_000;
		let manifestB = "";
		while (Date.now() < deadline) {
			manifestB = firstManifest(recordB);
			if (manifestB) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.ok(manifestB, "开关放行必须实际提交 Pod manifest");
		assert.ok(!/runtimeClassName/.test(manifestB), "放行产物仍无 runtimeClassName（本地演练的明知偏差）");
		const sigB = await sigterm(gwB);
		assert.equal(sigB.code, 0, `gateway B SIGTERM 应有序退出（stderr: ${gwB.stderr().slice(-400)}）`);
	} finally {
		for (const c of entries) { try { c.kill("SIGKILL"); } catch { /* 已退出 */ } }
		jwksServer?.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ── W12-r3：审计失锁 healthz、旧锁文件升级全链 ─────────────────

test("modelgw/gitproxy healthz 反映审计健康：失锁后 503，不再谎报 200", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-hzaudit-"));
	const mgAuditFile = join(dir, "mgw.jsonl");
	const gpxAuditFile = join(dir, "gpx.jsonl");
	const mgAudit = AuditLog.open(mgAuditFile);
	const gpxAudit = AuditLog.open(gpxAuditFile);
	// 构造全部先行、listen 放进 try：构造期 throw 时不能留下已监听未关闭的服务吊住事件循环
	const mgw = new ModelGateway({
		port: 0,
		host: "127.0.0.1",
		token: "t".repeat(32),
		upstreams: [{ id: "smoke", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k".repeat(32) }],
		egressAllowlist: ["127.0.0.1"],
		audit: mgAudit,
	});
	const gpx = new GitCredentialProxy({
		port: 0,
		host: "127.0.0.1",
		mode: "production",
		masterKey: "b".repeat(64),
		registry: { url: "http://127.0.0.1:1/internal/git/registry", internalToken: "x".repeat(16), pollMs: 5_000 },
		repos: [{ name: "x.test/y.git", upstream: "http://127.0.0.1:9/y.git", token: "u".repeat(16) }],
		audit: gpxAudit,
	});
	try {
		const mgwPort = await mgw.listen();
		const gpxPort = await gpx.listen();
		const hz = async (port: number) => (await fetch(`http://127.0.0.1:${port}/healthz`)).status;
		assert.equal(await hz(mgwPort), 200);
		assert.equal(await hz(gpxPort), 200);
		// 外力删除两个审计锁文件 → healthz 必须 503（K8s 摘流），healthy 粘滞翻红
		rmSync(`${mgAuditFile}.lock.sqlite`);
		rmSync(`${gpxAuditFile}.lock.sqlite`);
		assert.equal(await hz(mgwPort), 503);
		assert.equal(await hz(gpxPort), 503);
		assert.equal(mgAudit.healthy, false);
		assert.equal(gpxAudit.healthy, false);
	} finally {
		await mgw.close();
		await gpx.close();
		mgAudit.close();
		gpxAudit.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("旧锁文件真实旧名：gateway.lock 与 <审计>.lock 对新版无效 → 启动成功 → 停机 backup 成功 → restore 成功", async () => {
	const dir = mkdtempSync(join(tmpdir(), "w12-oldlock-"));
	const port = await freePort();
	const workspaceRoot = join(dir, "workspaces");
	const stateRoot = `${workspaceRoot}.state`; // demo 入口的默认 stateRoot（workspaceRoot+".state"）
	const auditFile = join(dir, "audit", "gateway.jsonl");
	const legacy = JSON.stringify({ pid: 1234, hostname: "old-node", nonce: "legacy-nonce", startedAt: "2025-01-01T00:00:00Z" });
	mkdirSync(stateRoot, { recursive: true });
	mkdirSync(dirname(auditFile), { recursive: true });
	// 真实旧版锁文件名（旧版 JSON 格式）：新版不读取、不删除
	writeFileSync(join(stateRoot, "gateway.lock"), legacy);
	writeFileSync(join(stateRoot, "gateway.jsonl.lock"), legacy); // 旧审计锁残留在 stateRoot 内
	writeFileSync(`${auditFile}.lock`, legacy); // 旧审计锁在审计文件旁（stateRoot 外）
	const gw = startEntry("src/gateway/server.ts", {
		PERIMETER_MODE: "demo",
		PORT: String(port),
		HOST: "127.0.0.1",
		PERIMETER_AUDIT_FILE: auditFile,
		PERIMETER_WORKSPACES: workspaceRoot,
	});
	try {
		await waitReady(port, "/livez", `127.0.0.1:${port}`); // 旧锁文件对新版无效：正常启动
		const done = await sigterm(gw);
		assert.equal(done.code, 0);
	} finally {
		try { gw.child.kill("SIGKILL"); } catch { /* 已退出 */ }
	}
	mkdirSync(workspaceRoot, { recursive: true }); // backup 要求 workspaceRoot 存在
	const r = runBackup({ stateRoot, workspaceRoot, out: join(dir, "out"), auditFile });
	assert.equal(r.manifest.source.lockFound, "acquired");
	// 新旧两代锁文件一律不入备份
	assert.ok(
		!r.manifest.files.some((f) => f.path.includes("gateway.lock") || /\.lock(\.sqlite(-journal)?)?$/.test(f.path)),
		`锁文件不得进备份：${r.manifest.files.map((f) => f.path).join(",")}`,
	);
	// backup 绝不自动删除锁文件（可能仍由旧实例持有）
	for (const kept of [join(stateRoot, "gateway.lock"), join(stateRoot, "gateway.jsonl.lock"), `${auditFile}.lock`]) {
		assert.ok(existsSync(kept), `backup 不得自动删除锁文件：${kept}`);
	}
	// 含旧锁残留的备份必须可恢复（恢复到新的空目录）
	const rState = join(dir, "r-state");
	const rWs = join(dir, "r-ws");
	const rAudit = join(dir, "r-audit", "gateway.jsonl");
	const report = await runRestore({ backup: r.backupDir, stateRoot: rState, workspaceRoot: rWs, auditFile: rAudit });
	assert.equal(report.audit.restored, true);
	assert.ok(existsSync(rAudit));
	rmSync(dir, { recursive: true, force: true });
});
