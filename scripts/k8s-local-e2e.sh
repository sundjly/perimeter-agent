#!/usr/bin/env bash
# W13 本机 K8s（OrbStack）集群级端到端实测（k8s-e2e）。
#
# 用仓库里的生产清单（安全语义不改；占位符只在临时目录渲染时替换）在真实 K8s 上跑通：
# production 网关 → kubectl 后端创建沙箱 Pod → repo-clone init 受信任 clone（经 gitproxy，
# 真实上游）→ 会话内模型调用（经 modelgw，上游为集群内 mock 模型）→ 工具在沙箱 Pod 内执行
# → 审计落盘可 audit:verify，并实测集群层安全属性（NetworkPolicy 归因矩阵 + Pod Security）。
#
# 用法：
#   scripts/k8s-local-e2e.sh up     # 构建/推送镜像 → canary → 渲染 → apply → 端口转发 → 就绪
#   scripts/k8s-local-e2e.sh test   # 会话/沙箱/clone 保护/NetworkPolicy 逐目标归因/PSA/恢复/审计断言
#   scripts/k8s-local-e2e.sh down   # 归档证据 → 核验归属后删除全部资源 → 清 secrets/render/E2E_ROOT → 清理确认
#
# W13-r2 状态生命周期：up 在任何资源创建前把最小 state（run_id/owner/计划资源名/context）
# 落盘并逐阶段追加；已有未清理 state 时 up 拒绝（提示先 down）；down 按 state + owner
# 核验清理部分完成的 up；context 不匹配时不删任何东西、保留 state、非零退出。
#
# W13-r3 收尾强化：①down 的 context 三方校验（current-context/state.context/固定 CTX）
# 在任何变更（含停 port-forward）之前；②初始 state 写 stage=init、全部 stage 读取容错
# （缺失按 unknown 继续清理）；③secrets/ 与 render/（含 IdP 私钥）在一切 down 出口经同一
# 收尾清除（EXIT trap 兜 fail）；④driver 每个 HTTP 请求有界超时 + 统一期限在首个网络
# 操作前启动（认证挂起不永久等待）；⑤归档 transcript 加 .gitignore 精确例外（*.log）。
#
# 硬性约束（与 docs/operations/deployment.md 同口径）：
# - 所有 kubectl 操作显式 --context orbstack，开头硬校验 context，拒绝其他 context。
# - 资源归属（W13-r1）：演练 namespace/registry 容器每次唯一（含 run id）且全部带
#   owner 标签；up 遇已存在且无本 run owner 标签的 namespace/容器立即拒绝；down 只删
#   核验归属后的资源并等 namespace 真正删除完成，不按固定名删。
# - runtimeClass：优先 PERIMETER_SANDBOX_RUNTIME_CLASS=crun（既有显式覆盖路径）；仅当
#   canary 实证节点运行时不支持该 handler 时，用「无 runtimeClassName 的本地模板副本 +
#   PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1 显式开关」回退并如实记录（不伪造 gvisor；
#   开关是 W13-r1 的产品语义，缺失 runtimeClassName 的 manifest 默认被 provisionPlan 拒绝）。
# - Secret 全部随机生成，只存在集群与临时目录（E2E_ROOT），不写仓库；证据归档前脱敏。
# - 断言逐条打印 PASS/FAIL/SKIP(external_blocked)；只有基础设施级错误才非零退出
#   （验收口径：实跑 exit 0，失败项如实）。
#
# 首跑实测的环境事实（脚本每次运行时重新探测并按结果自适应）：
# - OrbStack K8s v1.36.5 注册了 RuntimeClass crun 等，但 docker 运行时不支持该 handler
#   （FailedCreatePodSandBox: RuntimeHandler "crun" not supported）→ 自动 fallback。
# - OrbStack 的 CNI 真实执行 NetworkPolicy（deny-all 后跨 Pod 阻断），但生效有沉降延迟
#   → 归因矩阵全部带对照源 + 策略变异（删策略→可达→恢复→阻断）。
# - 集群内 DNS（coredns kubernetes 插件）对 cluster.local 返回 NXDOMAIN → 控制面互访
#   改用字面 Service ClusterIP（本地偏差，文档记录）。
# - kubelet 对缺失的文件型 subPath 自动创建目录而非文件（deploy/sandbox.yaml 的
#   initContainer 预创建修复即来源于此实测）。
set -euo pipefail

CTX="orbstack"
RUN_ID="$(date +%Y%m%d-%H%M%S)-$(printf '%05d' $((RANDOM % 100000)))"
NS="perimeter-e2e-${RUN_ID}"
PEER_NS="perimeter-e2e-peer-${RUN_ID}"
PROBE_NS="perimeter-e2e-probe-${RUN_ID}"
OWNER_LABEL_KEY="perimeter.dev/e2e-run"
OWNER_LABEL="${OWNER_LABEL_KEY}=${RUN_ID}"  # CLI 侧 key=value；清单里用 {$OWNER_LABEL_KEY: "$RUN_ID"}
REGISTRY_CONTAINER="perimeter-e2e-registry-${RUN_ID}"
REGISTRY="localhost:5000"
E2E_ROOT="${PERIMETER_E2E_ROOT:-/tmp/perimeter-k8s-e2e}"
PF_PORT="${PERIMETER_E2E_PF_PORT:-18787}"
GW_HOST_HEADER="gw.local.test:8787"
GW_ORIGIN="https://gw.local.test:8787"
ISSUER="https://mock-idp.local"
SESSION_ID="w13e2e01"
PROMPT_TEXT="E2E-PROMPT-MARKER：请用 bash 工具执行 hostname，并告诉我它的输出。"
FINAL_TEXT="E2E-DONE"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$E2E_ROOT/logs"
RENDER_DIR="$E2E_ROOT/render"
SECRET_DIR="$E2E_ROOT/secrets"
EVIDENCE_ROOT="$REPO/docs/k8s-e2e/evidence"

fail() { echo "E2E-FAIL: $*" >&2; exit 1; }
say() { echo "=== $*"; }

# ── kubectl 封装：显式 context + 开头硬校验 ──────────────────────
require_context() {
	local current
	current=$(kubectl config current-context 2>/dev/null || true)
	[ "$current" = "$CTX" ] || fail "kubectl context 必须是 ${CTX}，当前为「${current:-无}」，拒绝执行"
}
k() { kubectl --context "$CTX" "$@"; }
need_bin() { local b; for b in "$@"; do command -v "$b" >/dev/null 2>&1 || fail "缺少依赖命令：$b"; done; }

# ── 资源归属（W13-r1）：已存在的同名资源必须带本 run 的 owner 标签，否则拒绝 ──
require_owned_ns() { # $1=ns
	k get ns "$1" -o jsonpath='{.metadata.labels.perimeter\.dev/e2e-run}' 2>/dev/null | grep -qx "$RUN_ID" || \
		fail "namespace $1 已存在且无本 run 的 owner 标签（${OWNER_LABEL}），拒绝执行 —— 不动非本脚本创建的资源"
}
require_owned_container() { # $1=容器名
	docker inspect "$1" --format "{{index .Config.Labels \"${OWNER_LABEL_KEY}\"}}" 2>/dev/null | grep -qx "$RUN_ID" || \
		fail "容器 $1 已存在且无本 run 的 owner 标签（${OWNER_LABEL}），拒绝执行"
}

registry_up() {
	# 端口已被占用时：若是健康 registry 则必须是本 run 的容器（up 幂等重跑），否则拒绝
	if curl -fsS "http://127.0.0.1:5000/v2/" >/dev/null 2>&1; then
		require_owned_container "$REGISTRY_CONTAINER"
		echo "registry 已在 127.0.0.1:5000 服务（${REGISTRY_CONTAINER}，归属已核验），复用"
		return 0
	fi
	if docker inspect "$REGISTRY_CONTAINER" >/dev/null 2>&1; then
		require_owned_container "$REGISTRY_CONTAINER"
		docker start "$REGISTRY_CONTAINER" >/dev/null
	else
		# 端口被第三方进程占用时 docker run 直接失败（fail-closed，不复用不抢占）
		docker run -d --name "$REGISTRY_CONTAINER" --label "$OWNER_LABEL" -p 127.0.0.1:5000:5000 registry:2 >/dev/null
	fi
	local i
	for i in $(seq 1 30); do
		curl -fsS "http://127.0.0.1:5000/v2/" >/dev/null 2>&1 && return 0
		sleep 1
	done
	fail "本地 registry 未就绪（${REGISTRY_CONTAINER}，端口 5000 可能被占用）"
}

build_and_push() { # $1=名称 $2=dockerfile → 回显 registry digest 引用
	local name=$1 dockerfile=$2
	docker build -q -t "$name:build" -f "$dockerfile" "$REPO" >/dev/null
	docker tag "$name:build" "$REGISTRY/$name:e2e"
	docker push "$REGISTRY/$name:e2e" >/dev/null
	docker inspect --format '{{index .RepoDigests 0}}' "$REGISTRY/$name:e2e"
}

svc_ip() { # $1=service 名 $2=namespace：等待 ClusterIP 分配
	local name=$1 ns=$2 ip i
	for i in $(seq 1 60); do
		ip=$(k -n "$ns" get svc "$name" -o jsonpath='{.spec.clusterIP}' 2>/dev/null || true)
		if [ -n "$ip" ] && [ "$ip" != "None" ]; then echo "$ip"; return 0; fi
		sleep 1
	done
	fail "Service $name 未获得 ClusterIP"
}

wait_deploy_ready() { # $1=deployment 名（readiness 探针已含 Host 校验语义）
	k -n "$NS" rollout status "deploy/$1" --timeout=300s >/dev/null \
		|| { k -n "$NS" logs "deploy/$1" --all-containers --tail=30 2>&1 | tail -12 >&2 || true; fail "Deployment $1 未就绪"; }
}

pf_down_quiet() {
	if [ -f "$E2E_ROOT/port-forward.pid" ]; then
		kill "$(cat "$E2E_ROOT/port-forward.pid")" >/dev/null 2>&1 || true
		rm -f "$E2E_ROOT/port-forward.pid"
	fi
}

pf_up() { # （重）建端口转发并以 Host 头探活 readyz
	pf_down_quiet
	# 注意：该 kubectl 对 "127.0.0.1:port:port" 三段式解析失败（W13 实测），用两段式（默认绑本机回环）
	nohup kubectl --context "$CTX" -n "$NS" port-forward "svc/perimeter-gateway" "${PF_PORT}:8787" \
		> "$LOG_DIR/port-forward.log" 2>&1 &
	echo $! > "$E2E_ROOT/port-forward.pid"
	disown "$(cat "$E2E_ROOT/port-forward.pid")" 2>/dev/null || true # 脱离 job 表：kill 时不打印 Terminated 通知
	local i code
	for i in $(seq 1 30); do
		code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $GW_HOST_HEADER" "http://127.0.0.1:${PF_PORT}/readyz" 2>/dev/null || true)
		[ "$code" = "200" ] && return 0
		sleep 1
	done
	fail "经 port-forward 访问 /readyz 未就绪（Host: ${GW_HOST_HEADER}，日志 $LOG_DIR/port-forward.log）"
}

# ── 清单渲染：占位符替换只在临时目录（仓库清单不动）─────────────
write_split_python() {
	cat > "$E2E_ROOT/split-manifest.py" <<'PYEOF'
"""control-plane.yaml 按依赖拆两阶段：A=非 Deployment（Service 先建出 ClusterIP），
B=Deployment（env 要填 Service IP，必须在 A 之后渲染）。按原文档边界切片，不重排内容；
kind 判定用文本扫描，不依赖宿主 PyYAML。"""
import sys
src, outdir, nameA, nameB = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
text = open(src).read()
lines = text.split("\n")
boundary = [0]
for i, l in enumerate(lines):
	if l.strip() == "---":
		boundary.append(i)
boundary.append(len(lines))
A, B = [], []
for idx in range(len(boundary) - 1):
	start = boundary[idx] + (1 if boundary[idx] > 0 else 0)
	chunk = "\n".join(lines[start:boundary[idx + 1]]).strip("\n")
	if not chunk.strip():
		continue
	kind = next((l.split(":", 1)[1].strip() for l in chunk.split("\n") if l.startswith("kind: ")), "")
	(A if kind != "Deployment" else B).append(chunk)
open(f"{outdir}/{nameA}.yaml", "w").write("\n---\n".join(A) + "\n")
open(f"{outdir}/{nameB}.yaml", "w").write("\n---\n".join(B) + "\n")
PYEOF
}

write_annotate_python() {
	cat > "$E2E_ROOT/annotate-manifest.py" <<'PYEOF'
"""本地演练归属渲染（W13-r1）：①演练 namespace 替换（固定 perimeter → 唯一 run ns，
含 Namespace 对象自身）；②给每个文档的 metadata 注入 owner 标签（perimeter.dev/e2e-run）。
每处替换断言命中数与期望一致，漏一处都会让资源落到错误 namespace 或无归属 —— 静默失败不可接受。
纯文本切片处理，不依赖宿主 PyYAML；只改渲染产物，仓库清单不动。"""
import re
import sys
src, out, ns, run_id, expect_ns_obj, expect_field_ns = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5]), int(sys.argv[6])
t = open(src).read()
def sub(old, new, count, what):
	global t
	n = t.count(old)
	if n != count:
		sys.exit(f"归属渲染断言失败：{what} 期望 {count} 处，实际 {n} 处")
	t = t.replace(old, new)
# 锚定换行+两空格：裸串会被 "namespace: perimeter" 里的子串骗过。
# 只有 control-plane.yaml 含 Namespace 对象本身；netpol/policy-configmap 传 0。
sub("\n  name: perimeter\n", f"\n  name: {ns}\n", expect_ns_obj, "Namespace 对象名")
sub("namespace: perimeter", f"namespace: {ns}", expect_field_ns, "资源 namespace 字段")
OWNER = f"{run_id}"
docs = t.split("\n---\n")
out_docs = []
for doc in docs:
	lines = doc.split("\n")
	out_lines = lines
	for i, l in enumerate(lines):
		if l.rstrip() != "metadata:":
			continue
		# 先扫完整个 metadata 块找既有 labels:（name 可能在 labels 之前出现，
		# 边扫边插会产生重复键，kubectl 只认最后一个 —— owner 标签会被静默丢掉）。
		# 找不到 labels: 才在 metadata: 后新建块。
		labels_at = None
		j = i + 1
		while j < len(lines) and (lines[j].startswith(" ") or lines[j].startswith("\t") or lines[j].strip().startswith("#")):
			if lines[j].rstrip() == "  labels:" and labels_at is None:
				labels_at = j
			j += 1
		if labels_at is not None:
			out_lines = lines[:labels_at + 1] + [f"    perimeter.dev/e2e-run: {OWNER}"] + lines[labels_at + 1:]
		else:
			out_lines = lines[:i + 1] + ["  labels:", f"    perimeter.dev/e2e-run: {OWNER}"] + lines[i + 1:]
		break
	out_docs.append("\n".join(out_lines))
open(out, "w").write("\n---\n".join(out_docs))
print(f"已归属渲染 {out}（ns={ns}, run={OWNER}）")
PYEOF
}

write_render_python() {
	cat > "$E2E_ROOT/render-deployments.py" <<'PYEOF'
"""阶段 B 渲染：只替换占位符（镜像 digest、入口 Host、IdP/上游地址、K8s API CIDR、
ingress 占位、组映射）+ 最小本地适配（测试 IdP CA 信任、runtimeClass 模式）。
每处替换断言恰好发生 N 次，防静默漏替换。全部参数来自 argv（不依赖 shell 变量）。
namespace 与 owner 标签由 annotate-manifest.py 统一处理，本脚本不做。"""
import argparse, sys
p = argparse.ArgumentParser()
p.add_argument("src"); p.add_argument("out")
p.add_argument("--cp-image"); p.add_argument("--sb-image")
p.add_argument("--apiserver-cidr"); p.add_argument("--node-cidr")
p.add_argument("--gw-ip"); p.add_argument("--gpx-ip"); p.add_argument("--idp-ip"); p.add_argument("--model-ip"); p.add_argument("--mgw-ip")
p.add_argument("--apiserver-port", default="443")
p.add_argument("--host-header"); p.add_argument("--runtime-mode", choices=["crun", "fallback"])
a = p.parse_args()
t = open(a.src).read()

def sub(old, new, count=1, what=""):
	global t
	n = t.count(old)
	if n != count:
		sys.exit(f"渲染断言失败：{what or old[:40]} 期望 {count} 处，实际 {n} 处")
	t = t.replace(old, new)

# 1) 镜像（三入口 + 沙箱；另有一处在文件头注释里，同串替换无害）
sub("REGISTRY/perimeter-control-plane@sha256:DIGEST", a.cp_image, 4, "控制面镜像 digest")
sub("REGISTRY/customer-build-image@sha256:DIGEST", a.sb_image, 1, "沙箱镜像 digest")
# 2) 入口 Host/Origin 与探针 Host（测试钉住两处一致；同串全局替换安全）
n_host = t.count("gw.example.invalid:8443")
if n_host != 5:  # ALLOWED_HOSTS + ORIGINS + readiness/liveness/startup 探针
	sys.exit(f"渲染断言失败：gw.example.invalid:8443 期望 5 处，实际 {n_host} 处")
t = t.replace("gw.example.invalid:8443", a.host_header)
# 3) IdP / modelgw / gitproxy 地址（本集群 DNS 实测 NXDOMAIN：一律字面 ClusterIP，文档记录）
sub("https://idp.example.invalid/jwks.json", f"https://{a.idp_ip}:8443/jwks.json", 1, "JWKS URL")
n_iss = t.count("value: https://idp.example.invalid")
if n_iss != 1: sys.exit(f"渲染断言失败：OIDC issuer 期望 1 处，实际 {n_iss} 处")
t = t.replace("value: https://idp.example.invalid", f"value: https://mock-idp.local")
sub("value: http://model-gateway:8080/v1", f"value: http://{a.mgw_ip}:8080/v1", 1, "modelgw URL（网关→模型网关；modelgw 的上游 allowlist 才是 mock 模型 IP）")
sub("value: REPLACE-UPSTREAM-HOST", f"value: {a.model_ip}", 1, "modelgw egress allowlist")
sub("value: http://git-proxy:8080", f"value: http://{a.gpx_ip}:8080", 1, "git proxy URL")
sub("value: http://perimeter-gateway:8787/internal/git/registry",
	f"value: http://{a.gw_ip}:8787/internal/git/registry", 1, "registry URL")
sub("value: perimeter-gateway:8787", f"value: {a.gw_ip}:8787", 1, "PERIMETER_INTERNAL_HOSTS")
# 4) kube-apiserver 出站（TEST-NET 占位 → 真实端点；端点端口随集群而异（kubeadm 6443、
#    OrbStack 26443），本地实参替换。W13 实证：OrbStack 对 NetworkPolicy 真实执行
#    （deny-all 后同 ns 跨 Pod 均阻断），端口不匹配 = kubectl 后端连不上 apiserver）
sub("""        - ipBlock:
            cidr: 198.51.100.10/32
      ports:
        - protocol: TCP
          port: 443""",
	f"""        - ipBlock:
            cidr: {a.apiserver_cidr}
      ports:
        - protocol: TCP
          port: {a.apiserver_port}""", 1, "apiserver 出站")
# 5) ingress 占位标签 → 本地放行节点自身（port-forward 隧道源为 kubelet）。
#    生产要求真实 ingress controller 标签；此替换仅存在于临时渲染（本地偏差，文档记录）。
sub("""        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: replace-ingress-namespace
          podSelector:
            matchLabels:
              app.kubernetes.io/name: replace-ingress-controller""",
	f"""        - ipBlock:
            # 本地演练（W13）：放行节点自身 IP —— kubectl port-forward 隧道源自 kubelet。
            # 生产必须替换为真实 ingress controller 的 namespace/Pod 标签（fail-closed 原则不变）。
            cidr: {a.node_cidr}""", 1, "ingress 占位标签")
# 6) 组→作用域映射（测试组 dep → team-app/team；生产由人工按客户 IdP 组结构给）
sub("value: '{}'", "value: '{\"dep\":{\"repo\":\"team-app\",\"team\":\"team\"}}'", 1, "GROUP_SCOPES")
# 7) runtimeClass 模式
if a.runtime_mode == "crun":
	sub("value: gvisor", "value: crun", 1, "runtimeClass=crun")
else:
	sub("""            - name: PERIMETER_SANDBOX_RUNTIME_CLASS
              value: gvisor""",
	  """            # 本地回退（canary 实证节点运行时不支持 crun handler）：指向无 runtimeClassName
            # 的本地模板副本（ConfigMap 挂载）。生产语义不变；无内核级隔离已如实记录。
            # W13-r1：缺 runtimeClassName 的 manifest 被 provisionPlan 固定拒绝（fail-closed），
            # 本地演练走显式开关放行，启动日志有醒目告警 —— 不提供静默去隔离途径。
            - name: PERIMETER_SANDBOX_TEMPLATE
              value: /opt/perimeter/deploy/sandbox-local.yaml
            - name: PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS
              value: "1\"""",
	  1, "runtimeClass 回退+显式开关")
	sub("""        - name: state
          persistentVolumeClaim:
            claimName: perimeter-gateway-state""",
	  """        - name: sandbox-template-local
          configMap:
            name: perimeter-sandbox-template-local
        - name: state
          persistentVolumeClaim:
            claimName: perimeter-gateway-state""", 1, "模板 ConfigMap 卷")
	sub("""            - name: state
              mountPath: /var/lib/perimeter""",
	  """            - name: sandbox-template-local
              mountPath: /opt/perimeter/deploy/sandbox-local.yaml
              subPath: sandbox-local.yaml
              readOnly: true
            - name: state
              mountPath: /var/lib/perimeter""", 1, "模板 ConfigMap 挂载")
# 8) 测试 IdP CA 信任（production 只接受 https JWKS；自签 CA 走标准 NODE_EXTRA_CA_CERTS，
#    不放宽校验。仅存在于临时渲染，文档记录）
sub("""            - name: PERIMETER_GIT_GRANT_MASTER_KEY""",
	"""            - name: NODE_EXTRA_CA_CERTS
              value: /etc/perimeter/idp-ca/ca.crt
            - name: PERIMETER_GIT_GRANT_MASTER_KEY""", 1, "NODE_EXTRA_CA_CERTS env")
sub("""            - name: state
              mountPath: /var/lib/perimeter""",
	"""            - name: idp-ca
              mountPath: /etc/perimeter/idp-ca
              readOnly: true
            - name: state
              mountPath: /var/lib/perimeter""", 1, "CA 卷挂载")
sub("""        - name: state
          persistentVolumeClaim:
            claimName: perimeter-gateway-state""",
	"""        - name: idp-ca
          configMap:
            name: perimeter-idp-ca
        - name: state
          persistentVolumeClaim:
            claimName: perimeter-gateway-state""", 1, "CA 卷")
open(a.out, "w").write(t)
print(f"已渲染 {a.out}")
PYEOF
}

# ── 采集时脱敏（W13-r2）：transcript 先流式替换凭据再落盘，不事后删文件 ──
write_redact_python() {
	cat > "$E2E_ROOT/redact-stream.py" <<'PYEOF'
"""流式脱敏：按 values.txt 全部已知凭据值 → <redacted>。values.txt 尚不存在时直通
（彼时凭据还未生成，流里不存在秘密）；文件出现后加载一次。采集时即脱敏（先于
落盘/归档/截断），不整文件删除 —— 缺失文件与脱敏是两件事。
全程按字节处理（stdin.buffer）：kubectl exec 的 stderr 可能含非 UTF-8 字节，
按文本 decode 会让整条 transcript 管道崩掉（W13 实测）。"""
import os
import sys

path = sys.argv[1]
vals = []
loaded = False


def load():
	global vals, loaded
	if loaded or not os.path.exists(path):
		return
	try:
		with open(path, "rb") as fh:
			for line in fh:
				k, _, v = line.partition(b"=")
				v = v.strip()
				if k.strip() in {b"model_token", b"scoped_key", b"master_key", b"internal_token", b"upstream_git_token", b"scm_b64"} and len(v) >= 8:
					vals.append(v)
		loaded = True
	except OSError:
		pass


out = sys.stdout.buffer
for line in sys.stdin.buffer:
	load()
	for v in vals:
		line = line.replace(v, b"<redacted>")
	out.write(line)
PYEOF
}

write_driver() {
	cat > "$E2E_ROOT/driver.mjs" <<'JSEOF'
// W13 k8s-e2e 驱动：模拟前端经 WS 驱动 production 网关（JWT + CSRF + Cookie + Host/Origin 校验）。
// phase1：建会话 → prompt → mock 模型返回一次 bash(hostname) → 断言工具输出来自沙箱 Pod。
// phase2：网关 Pod 重建后重新 attach 同一会话 → 断言 durable 历史恢复。
// W13-r1 重试分类：clone 类失败 exit 75（候选；由 shell 层对照 gitproxy 审计的
// 快照过期类别后再决定是否重试）；其他失败立即 exit 1 不重试。每次尝试独立落盘证据。
import { readFileSync, writeFileSync } from "node:fs";
import { createSign, randomUUID } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const mode = arg("--mode", "phase1");
const port = Number(arg("--port"));
const hostHeader = arg("--host");
const origin = arg("--origin");
const sessionId = arg("--session");
const issuer = arg("--iss");
const keyPem = readFileSync(arg("--key"), "utf8");
const out = arg("--out");
const promptText = arg("--prompt", "");
const expect = arg("--expect", "");
const attempt = Number(arg("--attempt", "1"));
const reqTimeoutMs = Number(arg("--req-timeout", "15000")); // W13-r3：每个 HTTP 请求的有界超时

const wsMod = await import(pathToFileURL(process.env.E2E_WS_PATH).href);
const vm = await import(pathToFileURL(process.env.E2E_VIEWMODEL_PATH).href);
const pt = await import(pathToFileURL(process.env.E2E_PODTEMPLATE_PATH).href);
// ws 是 CJS：named export 形态在动态 import 下可能是 wsMod.WebSocket 或 wsMod.default.WebSocket
const WebSocket = wsMod.WebSocket ?? wsMod.default.WebSocket ?? wsMod.default.default.WebSocket;
const { initialState, reduce } = vm;
const { k8sNameFragment } = pt;

const b64u = (s) => Buffer.from(s).toString("base64url");
const h = b64u(JSON.stringify({ alg: "RS256", kid: "w13-e2e" }));
const c = b64u(JSON.stringify({ iss: issuer, aud: "perimeter", sub: "alice_001", exp: Math.floor(Date.now() / 1000) + 900, groups: ["dep"] }));
const signer = createSign("sha256");
signer.update(`${h}.${c}`);
const jwt = `${h}.${c}.${signer.sign(keyPem).toString("base64url")}`;

// undici fetch 会按 URL 重写 Host 头（覆盖不生效 → 421），必须用 node:http 显式设 Host
const httpJson = (method, path, headers) => new Promise((resolve, reject) => {
	const req = http.request({ host: "127.0.0.1", port, path, method, headers: { host: hostHeader, ...headers } }, (res) => {
		let body = "";
		res.on("data", (c) => (body += c));
		res.on("end", () => {
			clearTimeout(timer);
			if (res.statusCode !== 204 && res.statusCode !== 200) {
				reject(new Error(`${method} ${path} → ${res.statusCode} ${body.slice(0, 200)}`));
				return;
			}
			resolve({ status: res.statusCode, setCookie: res.headers["set-cookie"]?.[0] ?? "", body });
		});
	});
	// W13-r3：每个请求有界超时 —— 到点销毁请求并 reject，认证/CSRF「接受连接但不响应」不再永久等待
	const timer = setTimeout(() => {
		req.destroy(new Error(`${method} ${path} 超时（${reqTimeoutMs}ms 无响应，请求已销毁）`));
	}, reqTimeoutMs);
	req.on("error", (e) => { clearTimeout(timer); reject(e); });
	req.end();
});

let sess;
// W13-r2：结果对象在**首个可失败操作之前**初始化（旧实现在 auth 之后才定义 result，
// auth 的 catch 引用它直接 TDZ ReferenceError，原始错误被遮蔽、attempt json 不落盘）。
// 认证/CSRF/连接/超时统一走 die() 收尾：脱敏后写 attempt json，再非零退出。
const result = { ok: false, attempt, sessionId, podNameExpected: `perimeter-sandbox-${k8sNameFragment(sessionId)}`,
	toolOutputs: [], assistantTexts: [], errors: [], snapshots: 0, historyFound: false, cloneCandidate: false };
// W13-r3：统一期限在**首个网络操作之前**启动（旧实现在 WS 建立后才计时，认证/CSRF 挂起无界）；
// finish 统一清理。240s 内未完成（含认证/CSRF/连接）即脱敏落盘 attempt json 并非零退出。
const deadline = setTimeout(() => { result.errors.push("统一期限（240s）内未完成"); finish(1); }, 240_000);
let ws = null;
let cookie = "";
let csrf = "";
const finish = (code) => {
	clearTimeout(deadline);
	try { ws?.close(); } catch {}
	// 落盘前脱敏：cookie/CSRF/JWT 是本进程持有的活凭据，不得进 attempt 证据。
	// 先脱敏后写盘（不整文件删除 —— 缺证据与脱敏是两件事）。
	let text = JSON.stringify(result, null, 1);
	for (const s of [cookie, csrf, jwt]) {
		if (s && s.length >= 12) text = text.split(s).join("<redacted>");
	}
	writeFileSync(out, text + "\n");
	process.exit(code);
};
const die = (code, ...msgs) => { for (const m of msgs) result.errors.push(String(m).slice(0, 500)); finish(code); };
try {
	sess = await httpJson("POST", "/auth/session", { origin, authorization: `Bearer ${jwt}` });
} catch (e) {
	die(1, `认证失败：${e}`);
}
cookie = sess.setCookie.split(";")[0];
if (!cookie) die(1, "未获得会话 cookie");
try {
	csrf = JSON.parse((await httpJson("GET", "/auth/csrf", { cookie })).body).csrf;
} catch (e) {
	die(1, `CSRF 获取失败：${e}`);
}
if (!csrf) die(1, "未获得 CSRF token");

ws = new WebSocket(`ws://127.0.0.1:${port}/?session=${sessionId}`, [csrf], {
	headers: { Host: hostHeader, Origin: origin, Cookie: cookie },
});
ws.on("error", (e) => { result.errors.push(String(e)); finish(1); });
let state = initialState();
ws.on("message", (raw) => {
	const frame = JSON.parse(String(raw));
	if (!frame.event) return;
	state = reduce(state, frame.event);
	const ev = frame.event;
	if (ev.type === "session.snapshot") result.snapshots += 1;
	if (ev.type === "error") {
		result.errors.push(ev.message);
		// 只把 clone 类失败标为可重试候选（exit 75）；重试的依据必须由 shell 层拿
		// gitproxy 审计的快照过期类别核对，这里不臆断归因。其余失败立即失败。
		if (ev.message.includes("会话启动失败") && ev.message.includes("clone")) {
			result.cloneCandidate = true;
			result.errors.push(`clone 类失败候选（attempt ${attempt}），交由 shell 核对 gitproxy 审计证据`);
			clearTimeout(deadline);
			finish(75);
		}
		if (ev.message.includes("会话启动失败")) { clearTimeout(deadline); finish(1); }
	}
	for (const t of state.tools ?? []) if (t.output && !result.toolOutputs.includes(t.output)) result.toolOutputs.push(t.output);
	for (const m of state.messages ?? []) if (m.text && !result.assistantTexts.includes(m.text)) result.assistantTexts.push(m.text);
	if (state.approvals?.length) result.errors.push("意外出现待审批（预期 bash hostname 直接放行）");

	if (mode === "phase1") {
		const finalHit = result.assistantTexts.some((t) => t.includes("E2E-DONE"));
		const toolHit = result.toolOutputs.some((o) => o.includes(result.podNameExpected));
		if (finalHit && toolHit && !result.ok) {
			result.ok = true;
			result.toolOutputForPod = result.toolOutputs.find((o) => o.includes(result.podNameExpected));
			clearTimeout(deadline);
			console.log(`DRIVER-PHASE1-OK pod=${result.podNameExpected}`);
			setTimeout(() => finish(0), 500);
		}
	} else {
		// phase2：attach 后快照/增量里同时找回 prompt 标记与最终文本 → durable 历史恢复
		//（phase1 的模型流必须已产出最终文本；phase1 失败时这里永远不命中，超时如实报告）
		const msgs = (state.messages ?? []).map((m) => m.text ?? "").join("\n");
		if (msgs.includes("E2E-PROMPT-MARKER") && msgs.includes(expect)) result.historyFound = true;
		if (result.historyFound) {
			result.ok = true;
			result.messages = state.messages?.length ?? 0;
			clearTimeout(deadline);
			console.log(`DRIVER-PHASE2-OK messages=${result.messages}`);
			setTimeout(() => finish(0), 500);
		}
	}
});
ws.on("open", () => {
	if (mode === "phase1") ws.send(JSON.stringify({ type: "prompt", text: promptText, requestId: randomUUID() }));
});
JSEOF
}

render_mock_scripts() { # mock 脚本与 Service（Service 先 apply，ClusterIP 先分配；无外部依赖）
	local cp_image sb_image
	cp_image=$(cat "$E2E_ROOT/cp_image.txt")
	sb_image=$(cat "$E2E_ROOT/sb_image.txt")
	# mock-model：OpenAI 兼容 SSE，脚本化「一次 bash 工具调用 → 文本」（协议与
	# tests/fixtures/mock-model.mjs 相同；镜像内无 tests/，故内嵌同款实现）
	cat > "$RENDER_DIR/mock-model.mjs" <<'JSEOF'
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
const port = Number(process.argv[2] ?? 8080);
const script = JSON.parse(readFileSync(process.argv[3] ?? "/cm/script.json", "utf8"));
let turn = 0;
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
createServer((req, res) => {
	if (!req.url?.includes("/chat/completions")) { res.writeHead(404).end(); return; }
	let body = "";
	req.on("data", (c) => { body += c; });
	req.on("end", () => {
		const step = script[turn] ?? { text: "no more script" };
		turn += 1;
		console.log(`mock-model turn=${turn}`);
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		if (step.tool) {
			sse(res, { id: `c${turn}`, object: "chat.completion.chunk", created: 0, model: "mock",
				choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${turn}`, type: "function",
					function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) } }] }, finish_reason: null }] });
			sse(res, { id: `c${turn}`, object: "chat.completion.chunk", created: 0, model: "mock",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
		} else {
			sse(res, { id: `c${turn}`, object: "chat.completion.chunk", created: 0, model: "mock",
				choices: [{ index: 0, delta: { role: "assistant", content: step.text ?? "" }, finish_reason: null }] });
			sse(res, { id: `c${turn}`, object: "chat.completion.chunk", created: 0, model: "mock",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});
}).listen(port, "0.0.0.0", () => console.log("mock-model ready"));
JSEOF
	# 测试 IdP：https JWKS（production 只接受 https；自签 CA 由网关 NODE_EXTRA_CA_CERTS 信任）
	cat > "$RENDER_DIR/mock-idp.mjs" <<'JSEOF'
import { createServer } from "node:https";
import { readFileSync } from "node:fs";
import { createPublicKey } from "node:crypto";
const tls = { key: readFileSync("/tls/tls.key"), cert: readFileSync("/tls/tls.crt") };
const jwk = createPublicKey(readFileSync("/tls/tls.crt")).export({ format: "jwk" });
const body = JSON.stringify({ keys: [{ ...jwk, kid: "w13-e2e", alg: "RS256", use: "sig" }] });
createServer(tls, (req, res) => {
	if (req.url === "/jwks.json") { res.writeHead(200, { "content-type": "application/json" }).end(body); return; }
	res.writeHead(404).end();
}).listen(8443, "0.0.0.0", () => console.log("mock-idp ready"));
JSEOF
	# mock SCM：最小 git smart-HTTP 上游（校验组织凭据 + __seen 证据端点）
	cat > "$RENDER_DIR/mock-scm.mjs" <<'JSEOF'
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
const repoRoot = process.argv[2];
const requiredAuth = process.argv[3];
const port = Number(process.argv[4] ?? 8080);
const seen = [];
const run = (cmd, args, req, res, ctype) => {
	res.writeHead(200, { "content-type": ctype, "cache-control": "no-cache" });
	const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"] });
	req.pipe(child.stdin);
	child.stdout.pipe(res);
	child.on("error", () => res.end());
};
createServer((req, res) => {
	const url = new URL(req.url, "http://localhost");
	seen.push({ path: url.pathname, auth: req.headers.authorization ?? null });
	if (requiredAuth && req.headers.authorization !== requiredAuth) {
		res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end("unauthorized");
		return;
	}
	if (url.pathname === "/__seen") { res.writeHead(200).end(JSON.stringify(seen)); return; }
	const m = url.pathname.match(/^\/([^/]+)\/(info\/refs|git-upload-pack|git-receive-pack)$/);
	if (!m) { res.writeHead(404).end("not found"); return; }
	const dir = join(repoRoot, m[1]);
	if (!existsSync(dir)) { res.writeHead(404).end("no such repo"); return; }
	if (m[2] === "info/refs") {
		const service = url.searchParams.get("service");
		if (!service) { res.writeHead(400).end("dumb protocol not supported"); return; }
		res.writeHead(200, { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" });
		const head = `# service=${service}\n`;
		res.write(`${(head.length + 4).toString(16).padStart(4, "0")}${head}0000`);
		spawn(service, ["--stateless-rpc", "--advertise-refs", dir], { stdio: ["ignore", "pipe", "inherit"] }).stdout.pipe(res);
		return;
	}
	run(m[2], ["--stateless-rpc", dir], req, res, `application/x-${m[2]}-result`);
}).listen(port, "0.0.0.0", () => console.log("mock-scm ready"));
JSEOF
	# netpol 归因监听端：node http 服务（W13-r1：每条负控都要有可控监听端 + 对照源）
	cat > "$RENDER_DIR/netpol-listener.mjs" <<'JSEOF'
import { createServer } from "node:http";
createServer((_q, r) => { r.writeHead(200).end("listener-ok"); }).listen(8080, "0.0.0.0", () => console.log("listener ready"));
JSEOF
	# mock 组件清单（restricted 合规；Service 单独文件先行，ClusterIP 先分配；全部带 owner 标签）
	cat > "$RENDER_DIR/mock-svcs.yaml" <<EOF
apiVersion: v1
kind: Service
metadata:
  name: mock-idp
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  selector: {app.kubernetes.io/name: mock-idp}
  ports: [{port: 8443, targetPort: 8443}]
---
apiVersion: v1
kind: Service
metadata:
  name: mock-model
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  selector: {app.kubernetes.io/name: mock-model}
  ports: [{port: 8080, targetPort: 8080}]
---
apiVersion: v1
kind: Service
metadata:
  name: mock-scm
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  selector: {app.kubernetes.io/name: mock-scm}
  ports: [{port: 8080, targetPort: 8080}]
---
apiVersion: v1
kind: Service
metadata:
  name: netpol-listener
  namespace: $PEER_NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  selector: {app.kubernetes.io/name: netpol-listener}
  ports: [{port: 8080, targetPort: 8080}]
EOF
}

render_mock_workloads() { # 依赖：mock 脚本已生成、IdP 证书/Secret 已就绪、MOCK_SCM_B64 与 runtime_mode 在环境
	local cp_image sb_image
	cp_image=$(cat "$E2E_ROOT/cp_image.txt")
	sb_image=$(cat "$E2E_ROOT/sb_image.txt")
	cat > "$RENDER_DIR/mocks.yaml" <<EOF
apiVersion: v1
kind: ConfigMap
metadata:
  name: perimeter-mock-scripts
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
data:
  mock-idp.mjs: |
$(sed 's/^/    /' "$RENDER_DIR/mock-idp.mjs")
  mock-model.mjs: |
$(sed 's/^/    /' "$RENDER_DIR/mock-model.mjs")
  mock-scm.mjs: |
$(sed 's/^/    /' "$RENDER_DIR/mock-scm.mjs")
  netpol-listener.mjs: |
$(sed 's/^/    /' "$RENDER_DIR/netpol-listener.mjs")
  model-script.json: |
    [{"tool":"bash","args":{"command":"hostname"}},{"text":"$FINAL_TEXT 工具已在沙箱 Pod 内执行"}]
---
apiVersion: v1
kind: Secret
metadata:
  name: perimeter-mock-idp-tls
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
type: kubernetes.io/tls
data:
  tls.crt: $(base64 < "$SECRET_DIR/idp.crt" | tr -d '\n')
  tls.key: $(base64 < "$SECRET_DIR/idp.key" | tr -d '\n')
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: perimeter-idp-ca
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
data:
  ca.crt: |
$(sed 's/^/    /' "$SECRET_DIR/idp.crt")
---
apiVersion: v1
kind: Pod
metadata:
  name: mock-idp
  namespace: $NS
  labels: {app.kubernetes.io/name: mock-idp, $OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: idp
      image: $cp_image
      imagePullPolicy: IfNotPresent
      command: ["node", "/cm/mock-idp.mjs"]
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
      volumeMounts:
        - {name: scripts, mountPath: /cm, readOnly: true}
        - {name: tls, mountPath: /tls, readOnly: true}
  volumes:
    - {name: scripts, configMap: {name: perimeter-mock-scripts}}
    - {name: tls, secret: {secretName: perimeter-mock-idp-tls}}
---
apiVersion: v1
kind: Pod
metadata:
  name: mock-model
  namespace: $NS
  labels: {app.kubernetes.io/name: mock-model, $OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: model
      image: $cp_image
      imagePullPolicy: IfNotPresent
      command: ["node", "/cm/mock-model.mjs", "8080", "/cm/model-script.json"]
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
      volumeMounts:
        - {name: scripts, mountPath: /cm, readOnly: true}
  volumes:
    - {name: scripts, configMap: {name: perimeter-mock-scripts}}
---
apiVersion: v1
kind: Pod
metadata:
  name: mock-scm
  namespace: $NS
  labels: {app.kubernetes.io/name: mock-scm, $OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: scm
      image: $sb_image
      imagePullPolicy: IfNotPresent
      command: ["sh", "-c", "rm -rf /srv/git/app.git /tmp/seed && mkdir -p /srv/git /tmp/seed && cd /tmp/seed && git init -q -b main . && git config user.email seed@local && git config user.name seed && echo 'w13 k8s e2e seed' > README.md && echo 'w13-r1 clone guard' > AGENTS.md && git add . && git commit -qm seed && git init -q --bare -b main /srv/git/app.git && git push -q /srv/git/app.git main && exec node /cm/mock-scm.mjs /srv/git 'Basic $MOCK_SCM_B64' 8080"]
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
      volumeMounts:
        - {name: scripts, mountPath: /cm, readOnly: true}
        - {name: repos, mountPath: /srv/git}
        - {name: tmp, mountPath: /tmp}
  volumes:
    - {name: scripts, configMap: {name: perimeter-mock-scripts}}
    - {name: repos, emptyDir: {sizeLimit: 1Gi}}
    - {name: tmp, emptyDir: {sizeLimit: 256Mi}}
---
apiVersion: v1
kind: Pod
metadata:
  name: netpol-listener
  namespace: $NS
  labels: {app.kubernetes.io/name: netpol-listener, $OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: listener
      image: $cp_image
      imagePullPolicy: IfNotPresent
      command: ["node", "/cm/netpol-listener.mjs"]
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
      volumeMounts:
        - {name: scripts, mountPath: /cm, readOnly: true}
  volumes:
    - {name: scripts, configMap: {name: perimeter-mock-scripts}}
---
# 跨 namespace 负控的监听端（PEER_NS）：sandbox/控制面 → 跨 ns Service 应被拒。
# ConfigMap 是 namespace-scoped 的（NS 里的 perimeter-mock-scripts 在 PEER_NS 不可见），
# 这里用内联命令，不跨 ns 引用。
apiVersion: v1
kind: Pod
metadata:
  name: netpol-listener
  namespace: $PEER_NS
  labels: {app.kubernetes.io/name: netpol-listener, $OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: listener
      image: $cp_image
      imagePullPolicy: IfNotPresent
      command: ["node", "-e", "require('http').createServer((q,r)=>{r.writeHead(200);r.end('listener-ok')}).listen(8080,'0.0.0.0',()=>console.log('listener ready'))"]
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
---
# 无限制对照源（W13-r1）：不带任何被 NetworkPolicy 选中的标签 —— 先证明目标可达、
# 探测工具可用，再验证受限源的阻断才能归因到策略。
apiVersion: v1
kind: Pod
metadata:
  name: netpol-control
  namespace: $NS
  labels: {app.kubernetes.io/name: e2e-netpol-control, $OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: control
      image: $cp_image
      imagePullPolicy: IfNotPresent
      command: ["sh", "-c", "trap : TERM INT; sleep infinity & wait"]
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
EOF
	if [ "${runtime_mode:-}" = "fallback" ]; then
		# 去掉 runtimeClassName 行的本地沙箱模板（ConfigMap 承载；仓库清单不动）。
		# W13-r1：该回退必须搭配网关 env PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1
		# 才能通过 provisionPlan 的 fail-closed 门（渲染阶段注入），本地无内核级隔离如实记录。
		grep -v 'runtimeClassName: gvisor' "$REPO/deploy/sandbox.yaml" > "$RENDER_DIR/sandbox-local.yaml"
		cat > "$RENDER_DIR/sandbox-template-cm.yaml" <<EOF
apiVersion: v1
kind: ConfigMap
metadata:
  name: perimeter-sandbox-template-local
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
data:
  sandbox-local.yaml: |
$(sed 's/^/    /' "$RENDER_DIR/sandbox-local.yaml")
EOF
	fi
}

wait_mock_pod() { # $1=pod 名 $2=namespace（默认 NS）
	local name=$1 ns=${2:-$NS} phase="Pending" i
	for i in $(seq 1 90); do
		phase=$(k -n "$ns" get pod "$name" -o jsonpath='{.status.phase}' 2>/dev/null || echo Pending)
		[ "$phase" = "Running" ] && { echo "$name Running"; return 0; }
		sleep 2
	done
	k -n "$ns" logs "pod/$name" --tail=10 2>&1 | tail -8 >&2 || true
	fail "mock 组件 $name 未 Running（最后状态 ${phase}）"
}

runtime_canary() { # $1=sandbox 镜像 digest → 回显 crun|fallback
	local sb_image=$1 mode="crun" reason="" phase="Unknown" i
	cat > "$RENDER_DIR/crun-canary.yaml" <<EOF
apiVersion: v1
kind: Pod
metadata: {name: crun-canary, namespace: $PROBE_NS, labels: {$OWNER_LABEL_KEY: "$RUN_ID"}}
spec:
  runtimeClassName: crun
  restartPolicy: Never
  containers:
    - name: c
      image: $sb_image
      command: ["true"]
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
EOF
	k apply -f "$RENDER_DIR/crun-canary.yaml" >/dev/null
	for i in $(seq 1 40); do
		phase=$(k -n "$PROBE_NS" get pod crun-canary -o jsonpath='{.status.phase}' 2>/dev/null || echo Unknown)
		[ "$phase" = "Succeeded" ] && break
		reason=$(k -n "$PROBE_NS" get events -o jsonpath='{range .items[*]}{.message}{"\n"}{end}' 2>/dev/null | grep -m1 "RuntimeHandler" || true)
		[ -n "$reason" ] && break
		sleep 1
	done
	if [ "$phase" = "Succeeded" ]; then
		echo "crun"
	elif [ -n "$reason" ]; then
		{
			echo "本地偏差（runtimeClass）：canary 实证节点运行时不支持 crun handler："
			echo "  $reason"
			echo "沙箱以无 runtimeClassName 运行（W13-r1：经 PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1"
			echo "显式开关放行；无内核级隔离已如实记录；生产清单语义不变；生产集群验证 external_blocked）。"
		} > "$LOG_DIR/runtime-class-deviation.txt"
		echo "fallback"
	else
		k -n "$PROBE_NS" describe pod crun-canary > "$LOG_DIR/crun-canary-describe.txt" 2>&1 || true
		fail "crun canary 结果未知（phase=${phase}，无 RuntimeHandler 事件），拒绝猜测 —— 处置见 $LOG_DIR"
	fi
}

cmd_up() {
	require_context
	need_bin docker kubectl openssl python3 curl node
	# 归属检查先行：任何同名资源（namespace/容器）无本 run 标签即拒绝，绝不覆盖
	if k get ns "$NS" >/dev/null 2>&1; then require_owned_ns "$NS"; fi
	if k get ns "$PEER_NS" >/dev/null 2>&1; then require_owned_ns "$PEER_NS"; fi
	if k get ns "$PROBE_NS" >/dev/null 2>&1; then require_owned_ns "$PROBE_NS"; fi
	if docker inspect "$REGISTRY_CONTAINER" >/dev/null 2>&1; then require_owned_container "$REGISTRY_CONTAINER"; fi
	mkdir -p "$LOG_DIR" "$RENDER_DIR" "$SECRET_DIR"
	chmod 700 "$SECRET_DIR"
	pf_down_quiet
	# W13-r2 状态生命周期：已有未清理 state 时拒绝并保留旧 state（提示先 down）——
	# 旧实现每次 up 先删 state，up 中途失败/重复 up 会丢失资源归属，down 无从清理。
	if [ -f "$E2E_ROOT/state.env" ]; then
		echo "── 未清理的上一次 run 状态（保留，不覆盖）──" >&2
		cat "$E2E_ROOT/state.env" >&2
		fail "发现未清理的 run 状态：先执行 scripts/k8s-local-e2e.sh down 清理后再 up"
	fi
	# 最小 state 先落盘（任何资源创建之前）：run_id/owner/计划资源名/context。
	# 资源名全部由 RUN_ID 派生，此刻即确定；已发现的值与 stage 标记逐阶段追加。
	{
		echo "run_id=$RUN_ID"
		echo "ns=$NS"
		echo "peer_ns=$PEER_NS"
		echo "probe_ns=$PROBE_NS"
		echo "registry_container=$REGISTRY_CONTAINER"
		echo "context=$CTX"
		echo "status=up-in-progress"
		# W13-r3②：初始即写 stage=init —— registry 容器已建但首个 stage 追加前失败时，
		# down/test 的 stage 读取有值可读，不会因 grep 无匹配（pipefail rc=1）中途崩溃。
		echo "stage=init"
		echo "# 计划资源：registry 容器 ${REGISTRY_CONTAINER}；namespace ${NS} ${PEER_NS} ${PROBE_NS}（全部带 owner 标签 ${OWNER_LABEL}）"
	} > "$E2E_ROOT/state.env"

	say "up/1 镜像：本地 registry 推送取得真实 digest（含 W13-r1 修复后的模板/后端/audit CLI）"
	registry_up
	echo "stage=registry" >> "$E2E_ROOT/state.env"
	local cp_digest sb_digest
	docker build -q -t perimeter-control-plane:build -f "$REPO/deploy/control-plane.Dockerfile" "$REPO" >/dev/null
	cp_digest=$(build_and_push perimeter-control-plane "$REPO/deploy/control-plane.Dockerfile")
	sb_digest=$(build_and_push perimeter-sandbox "$REPO/deploy/sandbox.Dockerfile")
	echo "$cp_digest" > "$E2E_ROOT/cp_image.txt"
	echo "$sb_digest" > "$E2E_ROOT/sb_image.txt"
	echo "cp_image=$cp_digest" >> "$E2E_ROOT/state.env"
	echo "sb_image=$sb_digest" >> "$E2E_ROOT/state.env"
	echo "stage=images" >> "$E2E_ROOT/state.env"
	echo "control-plane=$cp_digest"
	echo "sandbox=$sb_digest"

	say "up/2 runtimeClass canary（crun handler 是否被节点运行时支持；probe ns 唯一且带 owner 标签）"
	k create ns "$PROBE_NS" >/dev/null 2>&1 || true
	k label ns "$PROBE_NS" "$OWNER_LABEL" --overwrite >/dev/null
	local runtime_mode
	runtime_mode=$(runtime_canary "$sb_digest")
	echo "runtime_mode=$runtime_mode" >> "$E2E_ROOT/state.env"
	echo "stage=canary" >> "$E2E_ROOT/state.env"
	echo "runtime_mode=$runtime_mode"
	[ -f "$LOG_DIR/runtime-class-deviation.txt" ] && cat "$LOG_DIR/runtime-class-deviation.txt"

	say "up/3 清单渲染脚本 + 阶段 A（namespace/SA/RBAC/PVC/Service + 占位 netpol；唯一 ns + owner 标签）"
	write_split_python
	write_render_python
	write_annotate_python
	write_redact_python
	write_driver
	local cp_ns_count
	cp_ns_count=$(grep -c 'namespace: perimeter' "$REPO/deploy/control-plane.yaml")
	python3 "$E2E_ROOT/annotate-manifest.py" "$REPO/deploy/control-plane.yaml" "$RENDER_DIR/control-plane.annotated.yaml" "$NS" "$RUN_ID" 1 "$cp_ns_count"
	python3 "$E2E_ROOT/annotate-manifest.py" "$REPO/deploy/policy-configmap.yaml" "$RENDER_DIR/policy-configmap.yaml" "$NS" "$RUN_ID" 0 1
	python3 "$E2E_ROOT/annotate-manifest.py" "$REPO/deploy/networkpolicy.yaml" "$RENDER_DIR/networkpolicy.yaml" "$NS" "$RUN_ID" 0 1
	python3 "$E2E_ROOT/split-manifest.py" "$RENDER_DIR/control-plane.annotated.yaml" "$RENDER_DIR" phaseA phaseB
	# 先 namespace（phaseA 内），再策略 ConfigMap 与沙箱出口策略
	k apply -f "$RENDER_DIR/phaseA.yaml" >/dev/null
	k apply -f "$RENDER_DIR/policy-configmap.yaml" >/dev/null
	k apply -f "$RENDER_DIR/networkpolicy.yaml" >/dev/null
	echo "stage=phaseA" >> "$E2E_ROOT/state.env"
	# 归属核验：namespace 必须已带 owner 标签（annotate 注入 + apply 落盘）
	require_owned_ns "$NS"
	local gw_ip mgw_ip gpx_ip
	gw_ip=$(svc_ip perimeter-gateway "$NS")
	mgw_ip=$(svc_ip model-gateway "$NS")
	gpx_ip=$(svc_ip git-proxy "$NS")
	echo "gw_ip=$gw_ip mgw_ip=$mgw_ip gpx_ip=$gpx_ip"
	{
		echo "gw_ip=$gw_ip"
		echo "mgw_ip=$mgw_ip"
		echo "gpx_ip=$gpx_ip"
	} >> "$E2E_ROOT/state.env"
	echo "stage=clusterips" >> "$E2E_ROOT/state.env"

	say "up/4 mock/监听端服务 ClusterIP（peer ns 一并创建并打 owner 标签）"
	k create ns "$PEER_NS" >/dev/null 2>&1 || true
	k label ns "$PEER_NS" "$OWNER_LABEL" --overwrite >/dev/null
	render_mock_scripts
	k apply -f "$RENDER_DIR/mock-svcs.yaml" >/dev/null
	local idp_ip model_ip scm_ip peer_ip
	idp_ip=$(svc_ip mock-idp "$NS")
	model_ip=$(svc_ip mock-model "$NS")
	scm_ip=$(svc_ip mock-scm "$NS")
	peer_ip=$(svc_ip netpol-listener "$PEER_NS")
	echo "idp_ip=$idp_ip model_ip=$model_ip scm_ip=$scm_ip peer_ip=$peer_ip"
	{
		echo "idp_ip=$idp_ip"
		echo "model_ip=$model_ip"
		echo "scm_ip=$scm_ip"
		echo "peer_ip=$peer_ip"
	} >> "$E2E_ROOT/state.env"
	echo "stage=mock-svcs" >> "$E2E_ROOT/state.env"

	say "up/5 测试 IdP 密钥/证书（https + SAN=ClusterIP）+ 随机 Secret"
	node -e '
		const { generateKeyPairSync } = require("node:crypto");
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		require("node:fs").writeFileSync(process.argv[1], privateKey.export({ type: "pkcs8", format: "pem" }));
	' "$SECRET_DIR/idp.key"
	openssl req -x509 -new -key "$SECRET_DIR/idp.key" -out "$SECRET_DIR/idp.crt" -days 2 -nodes \
		-subj "/CN=mock-idp.local" -addext "subjectAltName=IP:$idp_ip" >/dev/null 2>&1
	chmod 600 "$SECRET_DIR/idp.key" "$SECRET_DIR/idp.crt"
	local model_token scoped_key master_key internal_token upstream_git_token scm_b64
	model_token=$(openssl rand -hex 24)
	scoped_key=$(openssl rand -hex 48)
	master_key=$(openssl rand -hex 48)
	internal_token=$(openssl rand -hex 24)
	upstream_git_token=$(openssl rand -hex 16)
	scm_b64=$(printf 'x-access-token:%s' "$upstream_git_token" | base64)
	{
		echo "# 随机测试凭据（只存集群与本目录；down 时删除并核验归档未泄漏）"
		echo "model_token=$model_token"
		echo "scoped_key=$scoped_key"
		echo "master_key=$master_key"
		echo "internal_token=$internal_token"
		echo "upstream_git_token=$upstream_git_token"
		echo "scm_b64=$scm_b64"
	} > "$SECRET_DIR/values.txt"
	chmod 600 "$SECRET_DIR/values.txt"
	echo "stage=secrets" >> "$E2E_ROOT/state.env"
	# 幂等：先删后建（up 重跑时旧 Secret 必然过期，不复用）
	k -n "$NS" delete secret perimeter-gateway-secrets perimeter-modelgw-secrets perimeter-gitproxy-secrets --ignore-not-found >/dev/null 2>&1 || true
	k -n "$NS" create secret generic perimeter-gateway-secrets \
		--from-literal="model-proxy-token=$model_token" \
		--from-literal="model-scoped-key=$scoped_key" \
		--from-literal="git-grant-master-key=$master_key" \
		--from-literal="git-registry-internal-token=$internal_token" >/dev/null
	k -n "$NS" create secret generic perimeter-modelgw-secrets \
		--from-literal="modelgw-token=$model_token" \
		--from-literal="modelgw-upstreams-json=[{\"id\":\"mock\",\"baseUrl\":\"http://$model_ip:8080/v1\",\"apiKey\":\"$(openssl rand -hex 16)\"}]" >/dev/null
	k -n "$NS" create secret generic perimeter-gitproxy-secrets \
		--from-literal="gitproxy-repos-json=[{\"name\":\"git.internal/org/app.git\",\"upstream\":\"http://$scm_ip:8080/app.git\",\"username\":\"x-access-token\",\"token\":\"$upstream_git_token\"}]" >/dev/null

	say "up/6 mock 组件 + netpol 监听端/对照源（测试 IdP / mock 模型 / mock SCM）+ runtimeClass 模板"
	# render_mock_workloads 需要 MOCK_SCM_B64（mock-scm 容器命令里校验组织凭据）
	MOCK_SCM_B64="$scm_b64" render_mock_workloads
	if [ "$runtime_mode" = "fallback" ]; then
		k apply -f "$RENDER_DIR/sandbox-template-cm.yaml" >/dev/null
	fi
	k apply -f "$RENDER_DIR/mocks.yaml" >/dev/null
	wait_mock_pod mock-idp
	wait_mock_pod mock-model
	wait_mock_pod mock-scm
	wait_mock_pod netpol-listener
	wait_mock_pod netpol-listener "$PEER_NS"
	wait_mock_pod netpol-control
	echo "stage=mocks" >> "$E2E_ROOT/state.env"

	say "up/7 阶段 B：控制面三 Deployment（整份渲染后取 Deployment 部分；netpol 占位同步替换）"
	local apiserver_ip apiserver_port node_ip
	apiserver_ip=$(k -n default get endpoints kubernetes -o jsonpath='{.subsets[0].addresses[0].ip}' 2>/dev/null || true)
	apiserver_port=$(k -n default get endpoints kubernetes -o jsonpath='{.subsets[0].ports[0].port}' 2>/dev/null || true)
	[ -n "$apiserver_ip" ] || fail "无法取 kube-apiserver 端点 IP"
	[ -n "$apiserver_port" ] || apiserver_port=443
	node_ip=$(k get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}' | awk '{print $1}')
	{
		echo "apiserver_ip=$apiserver_ip"
		echo "apiserver_port=$apiserver_port"
		echo "node_ip=$node_ip"
	} >> "$E2E_ROOT/state.env"
	python3 "$E2E_ROOT/render-deployments.py" \
		"$RENDER_DIR/control-plane.annotated.yaml" "$RENDER_DIR/control-plane.rendered.yaml" \
		--cp-image "$cp_digest" --sb-image "$sb_digest" \
		--apiserver-cidr "$apiserver_ip/32" --apiserver-port "$apiserver_port" --node-cidr "$node_ip/32" \
		--gw-ip "$gw_ip" --gpx-ip "$gpx_ip" --idp-ip "$idp_ip" --model-ip "$model_ip" --mgw-ip "$mgw_ip" \
		--host-header "$GW_HOST_HEADER" --runtime-mode "$runtime_mode"
	python3 "$E2E_ROOT/split-manifest.py" "$RENDER_DIR/control-plane.rendered.yaml" "$RENDER_DIR" phaseA-r phaseB-r
	# A 部分重 apply（幂等；含渲染后的 netpol —— 入口从 fail-closed 占位换成节点放行）
	k apply -f "$RENDER_DIR/phaseA-r.yaml" >/dev/null
	k apply -f "$RENDER_DIR/phaseB-r.yaml" >/dev/null
	# W13 实测教训：spec 未变时 Deployment 不重建 Pod，而 Secret/ConfigMap（CA、Secret 凭据）
	# 已重新生成 —— Node 在首次 TLS 使用时缓存 CA bundle，旧进程拿着上一轮 CA 验签永远失败
	# （表现为 auth 401，重启 Pod 即恢复）。up 强制重建控制面进程，保证进程与当轮凭据一致。
	k -n "$NS" rollout restart deploy/perimeter-gateway deploy/perimeter-modelgw deploy/perimeter-gitproxy >/dev/null
	# mock 上游可加性出站策略（W13 本地专用；可加语义同 deploy/control-plane-egress.example.yaml：
	# 生产用审批过的 CIDR，这里用 mock Pod selector，不动主策略的最小放行面）
	cat > "$RENDER_DIR/mock-egress-netpol.yaml" <<EOF
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: perimeter-gateway-egress-mockidp
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  podSelector:
    matchLabels: {app.kubernetes.io/name: perimeter-gateway}
  policyTypes: [Egress]
  egress:
    - to:
        - podSelector:
            matchLabels: {app.kubernetes.io/name: mock-idp}
      ports: [{protocol: TCP, port: 8443}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: perimeter-modelgw-egress-mockmodel
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  podSelector:
    matchLabels: {app.kubernetes.io/name: model-gateway}
  policyTypes: [Egress]
  egress:
    - to:
        - podSelector:
            matchLabels: {app.kubernetes.io/name: mock-model}
      ports: [{protocol: TCP, port: 8080}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: perimeter-gitproxy-egress-mockscm
  namespace: $NS
  labels: {$OWNER_LABEL_KEY: "$RUN_ID"}
spec:
  podSelector:
    matchLabels: {app.kubernetes.io/name: git-proxy}
  policyTypes: [Egress]
  egress:
    - to:
        - podSelector:
            matchLabels: {app.kubernetes.io/name: mock-scm}
      ports: [{protocol: TCP, port: 8080}]
EOF
	k apply -f "$RENDER_DIR/mock-egress-netpol.yaml" >/dev/null
	# W13 实证：OrbStack 的 netpol 执行有就绪延迟（apply 后即测会误判为不执行），留沉降窗口
	echo "等待 NetworkPolicy 沉降（20s）..."
	sleep 20
	wait_deploy_ready perimeter-modelgw
	wait_deploy_ready perimeter-gitproxy
	wait_deploy_ready perimeter-gateway
	echo "stage=deployments" >> "$E2E_ROOT/state.env"

	say "up/8 JWKS 就绪探（经网关 Pod 真实拉取；吸收 RemoteJwks 首拉竞态，否则首轮 auth 可能 401）"
	local gw_pod_now jwks_code
	gw_pod_now=$(k -n "$NS" get pod -l app.kubernetes.io/name=perimeter-gateway -o jsonpath='{.items[0].metadata.name}')
	{
		for i in $(seq 1 30); do
			jwks_code=$(k -n "$NS" exec "$gw_pod_now" -c gateway -- node -e \
				"fetch('https://${idp_ip}:8443/jwks.json').then(r=>{console.log(r.status);process.exit(0)}).catch(e=>{console.log('ERR '+(e.cause?.code ?? e.message));process.exit(0)})" 2>/dev/null | tail -1)
			[ "$jwks_code" = "200" ] && break
			sleep 2
		done
	} 
	[ "$jwks_code" = "200" ] || fail "网关 Pod 拉不到 JWKS（最后结果 ${jwks_code}）—— 会话必然 401，先修环境再跑 test"
	echo "JWKS=${jwks_code}（经网关 Pod）"
	echo "stage=jwks" >> "$E2E_ROOT/state.env"

	say "up/9 端口转发 + readyz（Host: ${GW_HOST_HEADER}）"
	pf_up
	echo "stage=port-forward" >> "$E2E_ROOT/state.env"

	{
		echo "session_id=$SESSION_ID"
		echo "stage=up-done"
		echo "status=ready"
	} >> "$E2E_ROOT/state.env"
	echo "UP-DONE（runtime_mode=${runtime_mode}；下一步：scripts/k8s-local-e2e.sh test）"
}

# ── test 阶段辅助：node socket 探针 + 有界等期望 + 策略变异 ─────────
probe() { # $1=ns $2=pod $3=container $4=host $5=port [$6=timeout_s] → P_RES / P_ERR / P_RC
	local out rc=0
	out=$(k -n "$1" exec "$2" -c "$3" -- node -e '
		const net = require("node:net");
		const s = net.connect({ host: process.argv[1], port: Number(process.argv[2]) });
		const t = setTimeout(() => { s.destroy(); console.log("BLOCKED timeout"); process.exit(1); }, Number(process.argv[3]) * 1000);
		s.on("connect", () => { clearTimeout(t); s.destroy(); console.log("REACHABLE"); process.exit(0); });
		s.on("error", (e) => { clearTimeout(t); console.log("BLOCKED " + (e.code || e.message)); process.exit(1); });
	' "$4" "$5" "${6:-3}" 2>&1) || rc=$?
	P_RC=$rc # kubectl 自身退出码：负控证据必须能区分「策略阻断」与「exec 探测本身失败」
	# exec 非零退出时 kubectl 会在 stderr 追加 "command terminated with exit code 1"，
	# 必须抓探针自己的 REACHABLE/BLOCKED 行，抓不到才算探测失败
	P_ERR=$(printf '%s\n' "${out:-}" | grep -E '^(REACHABLE|BLOCKED)' | head -1)
	[ -z "$P_ERR" ] && P_ERR=$(printf '%s\n' "${out:-}" | tail -1)
	case "$P_ERR" in
		REACHABLE*) P_RES="REACHABLE" ;;
		BLOCKED*) P_RES="BLOCKED" ;;
		*) P_RES="PROBE_ERROR" ;; # exec 本身失败（Pod 不存在等）：负控不得据此判 PASS
	esac
}

wait_probe() { # $1..$6=probe 参数 $7=期望(REACHABLE|BLOCKED) $8=预算秒 → 0=达成
	local expected=$7 budget=$8 i
	for i in $(seq 1 $((budget * 2))); do
		probe "$1" "$2" "$3" "$4" "$5" "$6"
		[ "$P_RES" = "$expected" ] && return 0
		sleep 0.5
	done
	return 1
}

gpx_stale_denies() { # gitproxy 审计中「快照缺失或超过 maxStale」deny 计数（可重试类别的可核对证据）
	local gpx_pod cnt
	gpx_pod=$(k -n "$NS" get pod -l app.kubernetes.io/name=git-proxy -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
	[ -n "$gpx_pod" ] || { echo 0; return 0; }
	cnt=$(k -n "$NS" exec "$gpx_pod" -c gitproxy -- sh -c \
		"grep -c '快照缺失或超过 maxStale' /var/lib/perimeter/audit/gitproxy.jsonl 2>/dev/null" 2>/dev/null | tail -1)
	echo "${cnt:-0}"
}

run_driver() { # $1=phase $2=extra-args… → 带证据核对的重试（仅 clone 类 + gitproxy 快照过期 deny）
	local phase=$1
	shift
	local baseline now rc attempt out_file
	baseline=$(gpx_stale_denies)
	for attempt in 1 2 3 4 5 6; do
		out_file="$LOG_DIR/driver-${phase}-attempt${attempt}.json"
		set +e
		E2E_WS_PATH="$REPO/node_modules/ws/index.js" \
			E2E_VIEWMODEL_PATH="$REPO/web/view-model.js" \
			E2E_PODTEMPLATE_PATH="$REPO/src/deploy/pod-template.ts" \
			node "$E2E_ROOT/driver.mjs" --mode "$phase" --port "$PF_PORT" --host "$GW_HOST_HEADER" \
				--origin "$GW_ORIGIN" --session "$SESSION_ID" --iss "$ISSUER" \
				--key "$SECRET_DIR/idp.key" --attempt "$attempt" --out "$out_file" "$@"
		rc=$?
		set -e
		if [ "$rc" = "0" ]; then
			echo "driver ${phase} attempt ${attempt} exit 0（证据：${out_file}）"
			return 0
		fi
		# exit 75 = clone 类候选：必须拿 gitproxy 审计的新增快照过期 deny 核对后才重试
		if [ "$rc" = "75" ]; then
			now=$(gpx_stale_denies)
			if [ "$now" -gt "$baseline" ]; then
				echo "attempt ${attempt}: clone 失败且 gitproxy 审计新增快照过期 deny（${baseline}→${now}）→ 按固定类别重试"
				baseline=$now
				# W13 实测（r2 最终轮）：失败会话实例的回收是分钟级窗口，4s 内重试 attach 到
				# 的还是旧实例（无新 session.start 审计、僵尸快照、永不完成）；等回收后同 id
				# attach 才触发重建（probe 实证：repo.clone 审计带 repo-clone init 口径）。
				sleep 45
				continue
			fi
			echo "attempt ${attempt}: clone 失败但 gitproxy 审计无新增快照过期 deny（${baseline}→${now}）→ 不归因快照窗口，立即失败"
			return 1
		fi
		echo "attempt ${attempt}: 非 clone 类失败（exit ${rc}）→ 不重试，立即失败（证据：${out_file}）"
		return 1
	done
	echo "attempt 上限（6）内未成功，最后一次证据见 $out_file"
	return 1
}

cmd_test() {
	require_context
	[ -f "$E2E_ROOT/state.env" ] || fail "未找到 $E2E_ROOT/state.env —— 请先执行 up"
	# W13-r2：state 存在但 up 未完成（部分完成的 up）时 test 无法运行 —— 提示先 down 清理
	local test_stage
	# W13-r3②：stage 读取容错（缺失按未知继续）；裸 grep|tail|cut 在 grep 无匹配时 rc=1，
	# 经 pipefail 会让本命令在 set -e 下无声退出（RED 演练实证）。
	test_stage=$((grep -E '^stage=' "$E2E_ROOT/state.env" 2>/dev/null || true) | tail -1 | cut -d= -f2)
	[ "$test_stage" = "up-done" ] || [ "$test_stage" = "test-done" ] \
		|| fail "state 显示 up 未完成（stage=${test_stage:-未知}）—— 先执行 down 清理后再重新 up 与 test"
	write_driver  # 每次重生成，test 与脚本本体不脱节
	set -a
	# shellcheck disable=SC1091
	source "$E2E_ROOT/state.env"
	set +a
	# 归属参数以 up 时为准（脚本本体的 RUN_ID 是新值；不恢复会把本 run 资源判成无主）
	RUN_ID="$run_id"; NS="$ns"; PEER_NS="$peer_ns"; PROBE_NS="$probe_ns"; REGISTRY_CONTAINER="$registry_container"
	OWNER_LABEL="${OWNER_LABEL_KEY}=${RUN_ID}"  # CLI 侧 key=value；清单里用 {$OWNER_LABEL_KEY: "$RUN_ID"}
	local PASS=0 FAIL=0 SKIP=0
	pass() { echo "PASS: $*"; PASS=$((PASS + 1)); }
	failitem() { echo "FAIL: $*"; FAIL=$((FAIL + 1)); }
	skipitem() { echo "SKIP(external_blocked): $*"; SKIP=$((SKIP + 1)); }

	say "test/0 端口转发与健康 + 归属核验"
	pf_up || fail "网关经 port-forward 不可达"
	require_owned_ns "$NS"
	require_owned_ns "$PEER_NS"
	pass "演练 namespace 归属核验通过（$NS / $PEER_NS 带 ${OWNER_LABEL}）"
	local frag sb_pod gw_pod
	frag=$(node --input-type=module -e "
		const { k8sNameFragment } = await import('$REPO/src/deploy/pod-template.ts');
		console.log(k8sNameFragment('$SESSION_ID'));")
	sb_pod="perimeter-sandbox-$frag"
	gw_pod=$(k -n "$NS" get pod -l app.kubernetes.io/name=perimeter-gateway -o jsonpath='{.items[0].metadata.name}')
	echo "sandbox_pod=$sb_pod gateway_pod=$gw_pod"

	say "test/0b 认证失败路径（错误 IdP key → 拒绝且 attempt 证据落盘；W13-r2 driver 修复验证）"
	node -e '
		const { generateKeyPairSync, writeFileSync } = require("node:crypto");
		const fs = require("node:fs");
		fs.writeFileSync(process.argv[1], generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }));
	' "$SECRET_DIR/idp-wrong.key" 2>/dev/null || fail "无法生成错误 IdP key（openssl/node 环境异常）"
	local auth_rc=0 auth_out="$LOG_DIR/driver-authfail-attempt1.json"
	set +e
	E2E_WS_PATH="$REPO/node_modules/ws/index.js" \
		E2E_VIEWMODEL_PATH="$REPO/web/view-model.js" \
		E2E_PODTEMPLATE_PATH="$REPO/src/deploy/pod-template.ts" \
		node "$E2E_ROOT/driver.mjs" --mode phase1 --port "$PF_PORT" --host "$GW_HOST_HEADER" \
			--origin "$GW_ORIGIN" --session "$SESSION_ID" --iss "$ISSUER" \
			--key "$SECRET_DIR/idp-wrong.key" --attempt 1 --out "$auth_out" >/dev/null 2>&1
	auth_rc=$?
	set -e
	if [ "$auth_rc" != "0" ] && [ -f "$auth_out" ] \
		&& grep -q "认证失败" "$auth_out" && ! grep -q '"ok": true' "$auth_out"; then
		pass "认证失败路径：错误 IdP key → 网关拒绝（driver exit ${auth_rc}），attempt json 落盘且含固定类别错误"
	else
		failitem "认证失败路径异常（exit ${auth_rc}，attempt json 见 ${auth_out}）—— 错误凭据被接受或证据未落盘都是安全缺陷"
	fi

	say "test/0c 认证挂起负控（接受连接但不响应 → 有界超时自退且 attempt 证据落盘；W13-r3）"
	local hang_port hang_pid hang_rc=0 hi hang_out="$LOG_DIR/driver-authhang-attempt1.json"
	hang_port=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
	node -e 'require("http").createServer(function(){/* 接受连接但不响应 */}).listen(Number(process.argv[1]),"127.0.0.1",()=>console.log("hang-ready"))' "$hang_port" \
		> "$LOG_DIR/hang-server.log" 2>&1 &
	hang_pid=$!
	for hi in $(seq 1 20); do
		grep -q hang-ready "$LOG_DIR/hang-server.log" 2>/dev/null && break
		sleep 0.5
	done
	set +e
	E2E_WS_PATH="$REPO/node_modules/ws/index.js" \
		E2E_VIEWMODEL_PATH="$REPO/web/view-model.js" \
		E2E_PODTEMPLATE_PATH="$REPO/src/deploy/pod-template.ts" \
		timeout 30 node "$E2E_ROOT/driver.mjs" --mode phase1 --port "$hang_port" --host "$GW_HOST_HEADER" \
			--origin "$GW_ORIGIN" --session "$SESSION_ID" --iss "$ISSUER" \
			--key "$SECRET_DIR/idp-wrong.key" --req-timeout 3000 --attempt 1 --out "$hang_out" >/dev/null 2>&1
	hang_rc=$?
	set -e
	kill "$hang_pid" >/dev/null 2>&1 || true
	wait "$hang_pid" 2>/dev/null || true
	if [ "$hang_rc" = "1" ] && [ -f "$hang_out" ] \
		&& grep -q "超时" "$hang_out" && ! grep -q '"ok": true' "$hang_out"; then
		pass "认证挂起负控：接受连接不响应 → driver 有界超时自退（exit ${hang_rc}，<30s），attempt json 落盘含超时错误"
	else
		failitem "认证挂起负控异常（exit ${hang_rc}）—— 无界等待（外部 timeout 才杀掉）、自退码异常或证据未落盘（attempt json 见 ${hang_out}）"
	fi

	say "test/1 会话建立 → 沙箱 Pod 创建（repo-clone init 受信任 clone）→ 模型调用 → 工具在 Pod 内执行"
	if k -n "$NS" get pod "$sb_pod" >/dev/null 2>&1; then
		# 重复运行 test：上轮遗留的 Pod 与活跃会话仍在。**不删除** —— 网关内存里的
		# 活跃会话 attach 时不会重新 provision，删了 Pod 会让本轮断言全部落空（W13-r1 实测）。
		# 干净跑法：先 down 再 up（新 run 新 ns 新会话），首跑不会命中本分支。
		skipitem "沙箱 Pod 已存在（重复运行 test 的上轮遗留；保留原 Pod 与活跃会话继续断言；干净基线请 down 后重新 up）"
	else
		pass "会话建立前沙箱 Pod 不存在"
	fi
	local phase1_ok="no"
	if run_driver phase1 --prompt "$PROMPT_TEXT"; then
		phase1_ok="yes"
		pass "production 网关会话：JWT/CSRF/WS 接入 + repo-clone init clone（经 gitproxy）+ 模型调用（经 modelgw）+ bash 工具执行（driver phase1 exit 0）"
	else
		failitem "driver phase1 失败（见 $LOG_DIR/driver-phase1-attempt*.json）"
	fi

	say "test/2 沙箱 Pod 安全属性断言（对照 deploy/sandbox.yaml；clone 流形保护挂载保留）"
	local pod_json rc=0
	pod_json=$(k -n "$NS" get pod "$sb_pod" -o json 2>/dev/null) || rc=1
	if [ "$rc" = "1" ]; then
		failitem "沙箱 Pod $sb_pod 不存在"
	else
		echo "$pod_json" > "$LOG_DIR/sandbox-pod.json"
		if python3 - "$LOG_DIR/sandbox-pod.json" "$runtime_mode" <<'PYEOF'
import json, sys
pod = json.load(open(sys.argv[1]))
mode = sys.argv[2]
ok = True
def check(name, cond):
	global ok
	print(("PASS-IN-POD: " if cond else "FAIL-IN-POD: ") + name)
	ok = ok and cond
rc = pod["spec"].get("runtimeClassName")
if mode == "crun":
	check("runtimeClassName=crun", rc == "crun")
else:
	check("runtimeClassName 未设置（本地回退+显式开关放行，无内核级隔离，偏差已记录）", rc is None)
sc = pod["spec"].get("securityContext", {})
check("pod runAsNonRoot", sc.get("runAsNonRoot") is True)
check("pod runAsUser=10001", sc.get("runAsUser") == 10001)
check("pod seccomp=RuntimeDefault", sc.get("seccompProfile", {}).get("type") == "RuntimeDefault")
check("无 SA token（铁律2：凭据不进沙箱）", pod["spec"].get("automountServiceAccountToken") is False)
c = pod["spec"]["containers"][0]
cc = c.get("securityContext", {})
check("container readOnlyRootFilesystem", cc.get("readOnlyRootFilesystem") is True)
check("container allowPrivilegeEscalation=false", cc.get("allowPrivilegeEscalation") is False)
check("container capabilities drop ALL", cc.get("capabilities", {}).get("drop") == ["ALL"])
check("无 secret 卷挂进沙箱（铁律2）", not any("secret" in v for v in pod["spec"].get("volumes", [])))
check("image 为 digest 引用", "@sha256:" in c["image"])
# W13-r1：clone 流形保护挂载保留 + repo-clone init 在列且排最前
inits = pod["spec"].get("initContainers", [])
names = [i.get("name") for i in inits]
check("init=[repo-clone, prepare-protected-files]（受信任 init 阶段 clone）", names[:2] == ["repo-clone", "prepare-protected-files"])
rc_init = inits[0] if inits else {}
envs = {e.get("name"): e.get("value") for e in (rc_init.get("env") or [])}
check("repo-clone env PERIMETER_REPO_URL 由网关渲染", bool(envs.get("PERIMETER_REPO_URL")))
check("repo-clone 只读根+drop ALL", (rc_init.get("securityContext", {}).get("readOnlyRootFilesystem") is True) and (rc_init.get("securityContext", {}).get("capabilities", {}).get("drop") == ["ALL"]))
sub_paths = [m.get("subPath") for m in c.get("volumeMounts", []) if m.get("subPath")]
check("受保护 subPath 挂载保留（clone 流形不再整组让位）", len(sub_paths) >= 20)
check("保护挂载含 .git/config 与 AGENTS.md", (".git/config" in sub_paths) and ("AGENTS.md" in sub_paths))
agent_env = {e.get("name"): e.get("value") for e in (c.get("env") or [])}
check("clone 地址不进 agent 容器", "PERIMETER_REPO_URL" not in agent_env)
sys.exit(0 if ok else 1)
PYEOF
		then
			pass "沙箱 Pod 安全属性与 sandbox.yaml 一致 + clone 流形保护挂载保留（明细见上方 PASS-IN-POD）"
		else
			failitem "沙箱 Pod 安全属性断言存在失败项"
		fi
	fi
	# clone 流形的 OS 层保护实测（W13-r1 round-1 P1 的验收断言；W13-r2 收紧证据要求）：
	# bash 与 node 两套工具链写保护路径必须失败**且 stderr 命中 EROFS/Read-only**（只保存退出码
	# 不够 —— exec 故障也会非零），错误原文逐条落盘；写普通文件的成功对照 bash/node 各配一份。
	# （沙箱镜像无 python —— 用 node 作为第二工具链；镜像构成偏差已在实现记录注明。）
	say "test/2c clone 会话保护路径实测：bash/node 写保护路径均失败且报 EROFS，写普通文件成功（正负对照）"
	if k -n "$NS" get pod "$sb_pod" >/dev/null 2>&1; then
		probe_write() { # $1=工具(sh|node) $2=目标路径：负控写保护路径 → 0=被拒且 stderr 命中只读错误
			local tool=$1 target=$2 err rc=0
			# tag 必须单独声明：同一条 local 里引用刚声明的变量会在展开期撞上 set -u（W13 实测）
			local tag="protect-${tool}-$(echo "$target" | tr '/.' '__')"
			if [ "$tool" = "sh" ]; then
				err=$(k -n "$NS" exec "$sb_pod" -c agent -- sh -c "echo hacked >> /workspace/$target" 2>&1 >/dev/null) || rc=$?
			else
				err=$(k -n "$NS" exec "$sb_pod" -c agent -- node -e "require('fs').appendFileSync('/workspace/$target','hacked')" 2>&1 >/dev/null) || rc=$?
			fi
			printf '%s\n' "${err:-（stderr 空）}" > "$LOG_DIR/$tag.err"
			if [ "$rc" = "0" ]; then
				echo "  FAIL-IN-PROBE: $tool 写 $target 未被拒绝（exit 0，OS 层保护缺失）"
				return 1
			fi
			if ! printf '%s' "$err" | grep -qi "EROFS\|Read-only file system"; then
				echo "  FAIL-IN-PROBE: $tool 写 $target 非零退出但非只读错误（exit ${rc}，stderr 见 ${LOG_DIR}/${tag}.err）"
				return 1
			fi
			echo "  ok: $tool 写 $target 被拒（EROFS，stderr 见 $LOG_DIR/$tag.err）"
			return 0
		}
		local pw_fail="" w
		for w in "AGENTS.md" ".git/config" ".github/workflows/evil.yml" ".env"; do
			probe_write sh "$w" || pw_fail="${pw_fail} bash:$w"
			probe_write node "$w" || pw_fail="${pw_fail} node:$w"
			done
		if [ -z "$pw_fail" ]; then
			pass "bash/node 写 AGENTS.md/.git/config/.github/workflows/.env 全部失败且 stderr 命中 EROFS（8/8，逐条 stderr 在 $LOG_DIR/protect-*.err）"
		else
			failitem "保护路径写探针未达成只读拒绝：${pw_fail}（OS 层保护缺失或错误类别不符，stderr 见 $LOG_DIR/protect-*.err）"
		fi
		local pos="yes"
		k -n "$NS" exec "$sb_pod" -c agent -- sh -c "echo ok > /workspace/normal-e2e-bash.txt" >/dev/null 2>&1 || pos="bash"
		k -n "$NS" exec "$sb_pod" -c agent -- node -e "require('fs').writeFileSync('/workspace/normal-e2e-node.txt','ok')" >/dev/null 2>&1 || pos="${pos}-node"
		if [ "$pos" = "yes" ] && k -n "$NS" exec "$sb_pod" -c agent -- sh -c "test \$(cat /workspace/normal-e2e-bash.txt) = ok && test \$(cat /workspace/normal-e2e-node.txt) = ok" >/dev/null 2>&1; then
			pass "正负对照：bash/node 各自写普通文件成功且内容可读（排除探针自身故障假阳性）"
		else
			failitem "普通文件写对照失败（${pos}；保护负控的 EROFS 结论因此不可信）"
		fi
		if k -n "$NS" exec "$sb_pod" -c agent -- cat /workspace/README.md 2>/dev/null | grep -q "w13 k8s e2e seed"; then
			pass "clone 内容（README.md seed）可读"
		else
			failitem "clone 内容读失败（clone 未生效或内容不可读）"
		fi
	else
		failitem "沙箱 Pod 不存在（phase1 失败），保护路径实测不可进行"
	fi

	# 非 clone 流形的保护挂载/init 预创建：以仓库模板渲染（runtimeClass 显式去除，probe ns 可运行）
	say "test/2b 非 clone 流形 canary：受保护文件由 init 预创建为真实文件（kubelet 缺省建的是目录）"
	local canary_yaml="$RENDER_DIR/nonclone-canary.yaml"
	rm -f "$RENDER_DIR/nonclone-canary.yaml"
	# 非 clone 会话：runtimeClass 显式 null（本地模板回退）时必须同时设 ALLOW 开关（产品 fail-closed 门）
	local canary_prefix=()
	[ "$runtime_mode" = "fallback" ] && canary_prefix=(env PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1)
	if ${canary_prefix[@]+"${canary_prefix[@]}"} node --input-type=module -e "
	const { KubectlBackend } = await import('$REPO/src/gateway/execution-backend.ts');
	const b = new KubectlBackend({ podTemplate: 'perimeter-sandbox-{session}', namespace: '$NS',
		templatePath: '$REPO/deploy/sandbox.yaml', image: '$sb_image', runtimeClass: null });
	const plan = b.provisionPlan({ sessionId: 'w13canary01', workspace: '/w', extensionPath: '', policyFile: '/p', env: {} });
	const fs = await import('node:fs');
	fs.writeFileSync('$canary_yaml', plan.manifest);
	fs.writeFileSync('$RENDER_DIR/canary-name.txt', (plan.manifest.match(/name: (\S+)/) ?? [])[1] ?? '');
	console.log('canary rendered');
	"; then
		local canary_pod
		canary_pod=$(cat "$RENDER_DIR/canary-name.txt")
		k -n "$NS" delete pod "$canary_pod" --ignore-not-found --wait=true >/dev/null 2>&1 || true
		local canary_ok="no" phase="Unknown"
		if k apply -f "$canary_yaml" >/dev/null 2>&1; then
			local i
			for i in $(seq 1 45); do
				phase=$(k -n "$NS" get pod "$canary_pod" -o jsonpath='{.status.phase}' 2>/dev/null || echo Pending)
				[ "$phase" = "Running" ] && { canary_ok="yes"; break; }
				sleep 2
			done
		fi
		if [ "$canary_ok" = "yes" ] \
			&& k -n "$NS" exec "$canary_pod" -c agent -- test -f /workspace/.env 2>/dev/null \
			&& ! k -n "$NS" exec "$canary_pod" -c agent -- test -d /workspace/.env 2>/dev/null \
			&& k -n "$NS" exec "$canary_pod" -c agent -- test -f /workspace/.git/config 2>/dev/null; then
			pass "非 clone 流形：.env/.git/config 由 init 预创建为真实文件（受保护挂载语义成立）"
		else
			failitem "非 clone canary 验证失败（phase=${phase}）——见 $LOG_DIR/canary-describe.txt"
			k -n "$NS" describe pod "$canary_pod" > "$LOG_DIR/canary-describe.txt" 2>&1 || true
		fi
		k -n "$NS" delete pod "$canary_pod" --ignore-not-found --wait=false >/dev/null 2>&1 || true
	else
		failitem "非 clone canary 渲染失败（fallback 模式下未设 ALLOW 开关时应拒绝；设了仍失败见上方输出）"
	fi

	say "test/3 工具输出确出自沙箱 Pod（hostname == Pod 名）"
	if python3 -c "
import glob, json, sys
files = sorted(glob.glob('$LOG_DIR/driver-phase1-attempt*.json'))
ok = any(json.load(open(f)).get('toolOutputForPod') for f in files)
sys.exit(0 if ok else 1)"; then
		pass "bash 工具输出包含沙箱 Pod 名（${sb_pod} → 工具确在 Pod 内执行）"
	else
		failitem "工具输出中未找到 Pod 名 ${sb_pod}（见 $LOG_DIR/driver-phase1-attempt*.json）"
	fi

	say "test/4 NetworkPolicy 归因实测（W13-r2：每个拒绝目标各自完成 对照可达→受限阻断→删策略可达→恢复再阻断；结果写入 netpol.txt）"
	{
		echo "# NetworkPolicy 归因矩阵（W13-r2 $(date -u +%FT%TZ)）"
		echo "# 集群：$(k get nodes -o jsonpath='{.items[0].status.nodeInfo.kubeletVersion}')"
		echo "# 方法（W13-r2 逐目标归因，替代 r1 的分组变异）：每个拒绝目标独立做四步 ——"
		echo "#       ① 同目标对照源可达（证明目标可达/探针可用）→ ② 受限源阻断 →"
		echo "#       ③ 删对应策略后同目标可达（阻断归因到该策略）→ ④ 重apply后同目标再阻断。"
		echo "#       每步保留探测结果与 kubectl 退出码；无法归因记 UNKNOWN。"
		echo "# 注：③的变异窗口内对应 Pod 的策略暂时不在位（本地演练；恢复函数立即重apply）。"
	} > "$LOG_DIR/netpol.txt"
	local np_fail=0 np_unknown=0
	# 记录函数：np_log "标签" "期望" "结论"
	np_log() {
		local label=$1 verdict=$2 detail=$3
		echo "$label => $verdict ${detail:+（${detail}）}" | tee -a "$LOG_DIR/netpol.txt"
		case "$verdict" in
			PASS) pass "$label" ;;
			FAIL) failitem "$label ${detail}" ; np_fail=$((np_fail + 1)) ;;
			UNKNOWN) skipitem "${label}（不可归因：${detail}）"; np_unknown=$((np_unknown + 1)) ;;
		esac
	}
	local listener_ip peer_svc_ip
	listener_ip=$(k -n "$NS" get pod netpol-listener -o jsonpath='{.status.podIP}')
	peer_svc_ip=$peer_ip
	# ── 变异/恢复函数（逐策略组；恢复必须无条件重apply，变异失败也不能留在开放态）──
	mut_sandbox() { k -n "$NS" delete netpol perimeter-sandbox-egress >/dev/null; }
	restore_sandbox() { k apply -f "$RENDER_DIR/networkpolicy.yaml" >/dev/null; }
	mut_gw() { k -n "$NS" delete netpol perimeter-gateway-netpol perimeter-gateway-egress-mockidp >/dev/null; }
	mut_mgw() { k -n "$NS" delete netpol perimeter-modelgw-netpol perimeter-modelgw-egress-mockmodel >/dev/null; }
	mut_gpx() { k -n "$NS" delete netpol perimeter-gitproxy-netpol perimeter-gitproxy-egress-mockscm >/dev/null; }
	restore_ctl() { k apply -f "$RENDER_DIR/phaseA-r.yaml" >/dev/null; k apply -f "$RENDER_DIR/mock-egress-netpol.yaml" >/dev/null; }
	mut_gw_ingress() { k -n "$NS" delete netpol perimeter-gateway-netpol >/dev/null; }
	restore_gw_ingress() { k apply -f "$RENDER_DIR/phaseA-r.yaml" >/dev/null; }
	# 单目标四步归因：$1=标签 $2..$4=受限源(ns,pod,ctr) $5=host $6=port $7=同目标对照结果 $8=删策略函数 $9=恢复函数
	np_deny_case() {
		local label=$1 sns=$2 spod=$3 sctr=$4 host=$5 port=$6 ctl=$7 mutfn=$8 restfn=$9 mrc=0 rrc=0
		if [ "$ctl" != "REACHABLE" ]; then
			np_log "$label 拒" UNKNOWN "同目标对照源不可达（${ctl}），无法归因"
			return 0
		fi
		if ! wait_probe "$sns" "$spod" "$sctr" "$host" "$port" 3 BLOCKED 45; then
			np_log "$label 应拒未拒" FAIL "res=$P_RES err=$P_ERR rc=$P_RC"
			return 0
		fi
		echo "  ②受限阻断成立：res=$P_RES err=$P_ERR rc=$P_RC" >> "$LOG_DIR/netpol.txt"
		$mutfn || mrc=$?
		if [ "$mrc" != "0" ]; then
			np_log "$label 变异失败：删策略命令非零（rc=${mrc}）" FAIL "策略缺口可能未闭合，立即恢复"
			$restfn || true
			return 0
		fi
		if ! wait_probe "$sns" "$spod" "$sctr" "$host" "$port" 3 REACHABLE 40; then
			np_log "$label 变异失败：删策略后同目标仍不可达（阻断非该策略造成或沉降异常）" FAIL "res=$P_RES err=$P_ERR rc=$P_RC"
			$restfn || true
			return 0
		fi
		echo "  ③删策略后同目标可达（阻断归因到该策略）" >> "$LOG_DIR/netpol.txt"
		$restfn || rrc=$?
		if [ "$rrc" != "0" ]; then
			np_log "$label 恢复失败：重apply命令非零（rc=${rrc}）" FAIL "策略缺口未闭合（基础设施级，down 清理）"
			return 0
		fi
		if wait_probe "$sns" "$spod" "$sctr" "$host" "$port" 3 BLOCKED 45; then
			np_log "$label 拒（对照可达→受限阻断→删策略可达→恢复再阻断）" PASS "err=$(echo "${P_ERR}" | cut -c1-60) rc=$P_RC"
		else
			np_log "$label 变异恢复失败：重apply后同目标仍可达" FAIL "res=$P_RES err=$P_ERR rc=$P_RC"
		fi
	}

	# ── 对照源基线（每目标各一次：证明目标可达 + 探针可用；等不到就如实 UNKNOWN）──
	wait_probe "$NS" netpol-control control "$listener_ip" 8080 3 REACHABLE 12
	local ctl_listener="${P_RES}|${P_ERR}|rc=$P_RC"
	wait_probe "$NS" netpol-control control "$peer_svc_ip" 8080 3 REACHABLE 12
	local ctl_peer="${P_RES}|${P_ERR}|rc=$P_RC"
	wait_probe "$NS" netpol-control control 1.1.1.1 443 5 REACHABLE 15
	local ctl_pub="${P_RES}|${P_ERR}|rc=$P_RC"
	probe "$NS" netpol-control control 169.254.169.254 80 3
	local ctl_meta="$P_RES"
	{
		echo "对照源：→listener=${ctl_listener} →peer=${ctl_peer} →公网=${ctl_pub} →metadata=${ctl_meta}"
	} | tee -a "$LOG_DIR/netpol.txt"

	# ── A. 沙箱（同ns / 跨ns / 公网 / metadata 逐目标四步）──
	np_deny_case "沙箱→同ns监听端" "$NS" "$sb_pod" agent "$listener_ip" 8080 "${ctl_listener%%|*}" mut_sandbox restore_sandbox
	np_deny_case "沙箱→跨ns(peer svc)" "$NS" "$sb_pod" agent "$peer_svc_ip" 8080 "${ctl_peer%%|*}" mut_sandbox restore_sandbox
	np_deny_case "沙箱→公网 1.1.1.1:443" "$NS" "$sb_pod" agent 1.1.1.1 443 "${ctl_pub%%|*}" mut_sandbox restore_sandbox
	np_deny_case "沙箱→metadata 169.254.169.254" "$NS" "$sb_pod" agent 169.254.169.254 80 "$ctl_meta" mut_sandbox restore_sandbox
	# DNS 放行面（同一条 egress 策略内的 allow 规则）：真实探测
	local dns
	dns=$(k -n "$NS" exec "$sb_pod" -c agent -- sh -c \
		"nslookup -timeout=3 example.com >/dev/null 2>&1 && echo OK || echo FAIL" 2>/dev/null | tail -1)
	[ "$dns" = "OK" ] && np_log "沙箱→DNS（53）放行可用" PASS "" || np_log "沙箱→DNS 应放行被阻断" FAIL "res=$dns"

	# ── B. 控制面矩阵（gateway/modelgw/gitproxy 的公网、跨 ns、metadata 逐目标四步）──
	gw_pod=$(k -n "$NS" get pod -l app.kubernetes.io/name=perimeter-gateway -o jsonpath='{.items[0].metadata.name}')
	local mgw_pod gpx_pod
	mgw_pod=$(k -n "$NS" get pod -l app.kubernetes.io/name=model-gateway -o jsonpath='{.items[0].metadata.name}')
	gpx_pod=$(k -n "$NS" get pod -l app.kubernetes.io/name=git-proxy -o jsonpath='{.items[0].metadata.name}')
	local p name pod
	for pair in "gateway:$gw_pod:mut_gw" "modelgw:$mgw_pod:mut_mgw" "gitproxy:$gpx_pod:mut_gpx"; do
		name="${pair%%:*}"; pod="$(echo "${pair}" | cut -d: -f2)"; local mfn="$(echo "${pair}" | cut -d: -f3)"
		np_deny_case "${name}→公网 1.1.1.1:443" "$NS" "$pod" "$name" 1.1.1.1 443 "${ctl_pub%%|*}" "$mfn" restore_ctl
		np_deny_case "${name}→跨ns(peer svc)" "$NS" "$pod" "$name" "$peer_svc_ip" 8080 "${ctl_peer%%|*}" "$mfn" restore_ctl
		np_deny_case "${name}→metadata 169.254.169.254" "$NS" "$pod" "$name" 169.254.169.254 80 "$ctl_meta" "$mfn" restore_ctl
	done
	# 非授权入站：对照 = gitproxy→gateway:8787（同目标放行规则，先证目标在听/探针可用）；
	# 受限源 = netpol-control，四步归因（删 perimeter-gateway-netpol → 可达 → 恢复 → 再拒）
	wait_probe "$NS" "$gpx_pod" gitproxy "$gw_ip" 8787 3 REACHABLE 12
	local ctl_inbound="${P_RES}|${P_ERR}|rc=$P_RC"
	echo "入站对照源（gitproxy，同目标放行规则）：${ctl_inbound}" | tee -a "$LOG_DIR/netpol.txt"
	np_deny_case "非授权源→gateway:8787 入站拒" "$NS" netpol-control control "$gw_ip" 8787 "${ctl_inbound%%|*}" mut_gw_ingress restore_gw_ingress
	# 允许面：DNS 已真实探测；业务流允许面必须基于本轮已发生的真实流断言（W13-r2：
	# 不再无条件 PASS）—— phase1 成功才证明 gateway→modelgw（模型调用）、gitproxy→gateway
	#（registry 快照/clone）、gitproxy→mock-scm（clone 上游）三条真实发生过。
	if [ "$phase1_ok" = "yes" ]; then
		np_log "允许面：gateway→modelgw / gitproxy→gateway registry / gitproxy→mock-scm（本轮真实业务流已证）" PASS "见 test/1 与 clone 断言"
	else
		np_log "允许面（业务流）" UNKNOWN "phase1 未成功，本轮无业务流证据（不无条件宣称）"
	fi

	say "test/5 Pod Security restricted 实测（准入拒绝非合规 Pod；控制面在 restricted 下被准入）"
	cat > "$RENDER_DIR/psa-violation.yaml" <<EOF
apiVersion: v1
kind: Pod
metadata: {name: psa-violation-probe, namespace: $NS, labels: {$OWNER_LABEL_KEY: "$RUN_ID"}}
spec:
  restartPolicy: Never
  containers:
    - name: c
      image: $sb_image
      command: ["true"]
      securityContext: {runAsUser: 0}
EOF
	local psa_out psa_code=0
	psa_out=$(k -n "$NS" create -f "$RENDER_DIR/psa-violation.yaml" -o name 2>&1) || psa_code=$?
	if [ "$psa_code" != "0" ] && echo "$psa_out" | grep -qi "security\|restricted\|forbidden\|violat"; then
		pass "restricted 准入拒绝非合规 Pod（$(echo "$psa_out" | head -1 | cut -c1-100)）"
	elif [ "$psa_code" = "0" ]; then
		failitem "非合规 Pod 被准入（restricted 未生效），立即删除"
		k -n "$NS" delete pod psa-violation-probe --ignore-not-found >/dev/null 2>&1 || true
	else
		failitem "restricted 拒绝原因异常：$(echo "$psa_out" | head -1)"
	fi
	k -n "$NS" get pods -o jsonpath='{range .items[*]}{.metadata.name}={.status.phase}{"\n"}{end}' | sort | tee "$LOG_DIR/ns-pods.txt"
	pass "控制面/沙箱/mock/监听端 Pod 全部在 enforce=restricted namespace 下被准入（清单见 ns-pods.txt）"

	say "test/6 审计落盘 + repo.clone 审计（init 阶段口径）"
	if k -n "$NS" exec "$gw_pod" -c gateway -- test -f /var/lib/perimeter/audit/gateway.jsonl 2>/dev/null; then
		pass "审计文件已在网关 PVC 落盘"
	else
		failitem "审计文件缺失（$gw_pod:/var/lib/perimeter/audit/gateway.jsonl）"
	fi
	if k -n "$NS" exec "$gw_pod" -c gateway -- sh -c \
		"grep -c 'repo.clone.*repo-clone init' /var/lib/perimeter/audit/gateway.jsonl" 2>/dev/null | tail -1 | grep -qv '^0$'; then
		pass "repo.clone 审计在案（repo-clone init，Pod Ready=init exit 0）"
	else
		failitem "repo.clone 审计缺失或口径不符"
	fi

	say "test/7 网关 Pod 删除重建（Recreate、PVC 保留）→ 沙箱清理与会话恢复"
	k -n "$NS" delete pod "$gw_pod" --wait=true >/dev/null
	local waited=0
	while k -n "$NS" get pod "$sb_pod" >/dev/null 2>&1 && [ "$waited" -lt 120 ]; do
		sleep 2; waited=$((waited + 2))
	done
	if k -n "$NS" get pod "$sb_pod" >/dev/null 2>&1; then
		failitem "会话关闭（网关 drain）后沙箱 Pod 未被清理"
	else
		pass "会话结束/网关关停后沙箱 Pod 已清理（代理凭据随 emptyDir 销毁）"
	fi
	wait_deploy_ready perimeter-gateway
	pf_up || fail "网关重建后端口转发不可达"
	local gw_pod2
	gw_pod2=$(k -n "$NS" get pod -l app.kubernetes.io/name=perimeter-gateway -o jsonpath='{.items[0].metadata.name}')
	if [ "$gw_pod2" != "$gw_pod" ]; then
		pass "网关 Pod 已重建（$gw_pod → ${gw_pod2}），PVC 状态保留"
	else
		failitem "网关 Pod 未重建（仍为 ${gw_pod}）"
	fi
	if run_driver phase2 --expect "$FINAL_TEXT"; then
		pass "网关重建后同会话可恢复（durable 历史/快照重建；clone 失败仅在 gitproxy 审计存在快照过期证据时按固定类别重试，逐次证据落盘）"
	else
		failitem "会话恢复失败（如实记录，见 $LOG_DIR/driver-phase2-attempt*.json）"
	fi
	waited=0
	while ! k -n "$NS" get pod "$sb_pod" >/dev/null 2>&1 && [ "$waited" -lt 90 ]; do
		sleep 2; waited=$((waited + 2))
	done
	if k -n "$NS" get pod "$sb_pod" >/dev/null 2>&1; then
		pass "恢复的会话重建了沙箱 Pod（${sb_pod}，repo-clone 重新 clone）"
	else
		skipitem "恢复会话未触发新沙箱 Pod（attach 未发新 prompt 时不强制重建，如实记录）"
	fi

	say "test/8 网关 Pod 内 node scripts/audit-verify.ts exit 0（W14-r1：镜像已删 npm 工具链）"
	if k -n "$NS" exec "$gw_pod2" -c gateway -- node scripts/audit-verify.ts --file /var/lib/perimeter/audit/gateway.jsonl \
		> "$LOG_DIR/audit-verify.out" 2>&1; then
		pass "node scripts/audit-verify.ts exit 0（$(head -1 "$LOG_DIR/audit-verify.out" | cut -c1-90)…）"
	else
		failitem "node scripts/audit-verify.ts 非零退出（$(tail -2 "$LOG_DIR/audit-verify.out" | tr '\n' ' ' | cut -c1-140)）"
	fi

	say "SUMMARY pass=$PASS fail=$FAIL skip=${SKIP}（其中 netpol UNKNOWN=${np_unknown}）"
	if [ "$FAIL" -gt 0 ]; then
		echo "存在 FAIL 项：已逐条如实记录（验收口径：脚本 exit 0，失败项不隐瞒）——处置见 docs/implementation/k8s-e2e.md"
	fi
	echo "stage=test-done" >> "$E2E_ROOT/state.env"
	echo "TEST-DONE（原始证据在 ${LOG_DIR}；down 前自动归档到 $EVIDENCE_ROOT/<日期>-<runid>/）"
	return 0
}

archive_evidence() { # down 前把脱敏证据归档进仓库；缺失必需文件时如实标注（W13-r2）
	local ev_dir="$EVIDENCE_ROOT/$RUN_ID"
	mkdir -p "$ev_dir/logs"
	# 只拷 logs/（driver json、netpol、audit-verify、transcript 等；secrets/render 不拷）。
	# transcript 已在采集时按 values.txt 流式脱敏；归档后再跑一遍替换（纵深），**不删文件** ——
	# 缺失文件必须如实标注，不能用事后删除或补写摘要替代原始证据。
	if [ -d "$LOG_DIR" ]; then cp -R "$LOG_DIR/." "$ev_dir/logs/" 2>/dev/null || true; fi
	local leaked
	leaked=$(python3 - "$ev_dir" "$SECRET_DIR/values.txt" <<'PYEOF'
import os, sys

ev, vp = sys.argv[1], sys.argv[2]
vals = []
if os.path.exists(vp):
	for line in open(vp, encoding="utf-8"):
		k, _, v = line.partition("=")
		k, v = k.strip(), v.strip()
		if k in {"model_token", "scoped_key", "master_key", "internal_token", "upstream_git_token", "scm_b64"} and len(v) >= 8:
			vals.append(v)
leaked = []
for root, _dirs, files in os.walk(ev):
	for name in files:
		p = os.path.join(root, name)
		try:
			raw = open(p, encoding="utf-8").read()
		except (OSError, UnicodeDecodeError):
			# 与真凭据命中分开：stderr 直通 transcript，不计入 leaked（否则误报「凭据残留」）
			print("非UTF-8文件无法扫描替换（如实列出）: " + os.path.relpath(p, ev), file=sys.stderr)
			continue
		nw = raw
		for v in vals:
			nw = nw.replace(v, "<redacted>")
		if nw != raw:
			open(p, "w", encoding="utf-8").write(nw)
		if vals and any(v in nw for v in vals):
			leaked.append(os.path.relpath(p, ev))
print(",".join(leaked))
PYEOF
) || leaked="脱敏核验脚本失败"
	if [ -n "$leaked" ]; then
		echo "归档脱敏终检仍有凭据命中（已替换为 <redacted>，残留文件如下）：$leaked"
	else
		echo "归档脱敏核验：按 values.txt 全部值扫描归档目录，无残留"
	fi
	# 必需文件核对：缺失时归档失败（不宣称齐全）。test 产物只在 test 真实跑完后才必需。
	local stage_now="unknown" need_test="no" missing="" listed=""
	# W13-r3②：同 cmd_test 的容错（缺失按 unknown 继续清理，不因 grep rc=1 崩在删除之前）
	stage_now=$((grep -E '^stage=' "$E2E_ROOT/state.env" 2>/dev/null || true) | tail -1 | cut -d= -f2)
	[ "$stage_now" = "test-done" ] && need_test="yes"
	req() { # $1=文件名 $2=必需(yes/no)
		if [ -f "$ev_dir/logs/$1" ]; then
			listed="$listed logs/$1"
		elif [ "$2" = "yes" ]; then
			missing="$missing $1"
		else
			echo "  未产出：logs/${1}（本轮未运行该阶段，如实标注，不算缺失）"
		fi
	}
	req up-transcript.log yes
	req test-transcript.log "$need_test"
	req netpol.txt "$need_test"
	req driver-phase1-attempt1.json "$need_test"
	req audit-verify.out "$need_test"
	req sandbox-pod.json "$need_test"
	req ns-pods.txt "$need_test"
	local kctl_ver node_ver archive_ok="yes"
	[ -n "$missing" ] && archive_ok="no"
	kctl_ver=$(kubectl version --client 2>/dev/null | head -1 || true)
	node_ver=$(k get nodes -o jsonpath='{.items[0].status.nodeInfo.kubeletVersion}' 2>/dev/null || true)
	{
		echo "# W13 k8s-e2e 证据归档（W13-r3）"
		echo ""
		echo "- run_id: \`$RUN_ID\`"
		echo "- 归档时间: $(date -u +%FT%TZ)"
		echo "- kubectl: ${kctl_ver}；集群 kubelet: ${node_ver}；context: $CTX"
		echo "- control-plane 镜像: $(cat "$E2E_ROOT/cp_image.txt" 2>/dev/null || echo 未知)"
		echo "- sandbox 镜像: $(cat "$E2E_ROOT/sb_image.txt" 2>/dev/null || echo 未知)"
		echo "- runtime_mode / ns / IP / 端点 / stage：见 state.env.archive（随 state.env 拷贝）"
		echo "- 证据齐全: ${archive_ok}"
		echo "- 在档文件:${listed}"
		if [ -n "$missing" ]; then
			echo "- **缺失（必需）：${missing} —— 归档不齐全，不得据此宣称验收通过**"
		fi
		echo "- 命令与退出码：logs/up-transcript.log、logs/test-transcript.log（采集时已按 values.txt 脱敏；含每条断言 PASS/FAIL、protect-*.err 写探针 stderr、driver 逐 attempt json）"
		echo "- 脱敏：采集时流式替换（redact-stream.py）+ 归档后全目录替换，终检结果见 down 输出；secrets/ 与 render/ 不归档"
		echo "- 断言明细引用：docs/implementation/k8s-e2e.md 修复轮 r1/r2/r3 节"
	} > "$ev_dir/MANIFEST.md"
	cp "$E2E_ROOT/state.env" "$ev_dir/state.env.archive" 2>/dev/null || true
	EVIDENCE_DIR="$ev_dir"
	ARCHIVE_COMPLETE="$archive_ok"
	if [ "$archive_ok" = "no" ]; then
		echo "证据归档不齐全（缺失：${missing}）——见 $ev_dir/MANIFEST.md；down 将保留 E2E_ROOT 供复核并以非零退出"
	else
		echo "证据已归档（齐全）：$ev_dir"
	fi
}

down_secret_purge() { # W13-r3③：一切 down 出口统一清除 secrets/ 与 render/（render/mocks.yaml 含 IdP 私钥与 mock SCM 凭据，视为含秘密目录）
	local pfail="" touched=""
	if [ -d "$SECRET_DIR" ]; then
		touched="yes"
		rm -rf "$SECRET_DIR" 2>/dev/null || pfail="secrets"
	fi
	if [ -n "$pfail" ] && [ -f "$SECRET_DIR/values.txt" ]; then
		: > "$SECRET_DIR/values.txt" 2>/dev/null || true # rm 失败时就地抹凭据值（兜底，非清除宣称）
	fi
	if [ -d "$RENDER_DIR" ]; then
		touched="yes"
		rm -rf "$RENDER_DIR" 2>/dev/null || pfail="${pfail:+${pfail},}render"
	fi
	if [ -n "$pfail" ]; then
		echo "DOWN-SECRET-PURGE-FAIL: ${pfail} 删除失败 —— 含秘密目录仍在 ${E2E_ROOT}（如实报告，不宣称已清除）" >&2
		return 1
	fi
	if [ -n "$touched" ]; then
		echo "秘密清除收尾：secrets/、render/ 已删除"
	fi
	return 0
}

cmd_down() {
	# down：只在 state + owner 标签双重核验通过时删除。
	# W13-r3①：context 三方校验（current-context / state.context / 固定 CTX）必须在任何变更
	# 之前（含停 port-forward、删 pid 文件）；不一致非零退出并完整保留现场。
	local current stctx
	current=$(kubectl config current-context 2>/dev/null || true)
	[ "$current" = "$CTX" ] || fail "down 拒绝：current-context=「${current:-无}」≠ ${CTX} —— 未做任何变更（port-forward 与 state 均原样保留）"
	if [ -f "$E2E_ROOT/state.env" ]; then
		stctx=$((grep -E '^context=' "$E2E_ROOT/state.env" 2>/dev/null || true) | tail -1 | cut -d= -f2)
		[ "$stctx" = "$CTX" ] || fail "down 拒绝：state.context=「${stctx:-缺失}」≠ ${CTX} —— 未做任何变更，state.env 原样保留"
	fi
	# W13-r3③：此处之后的一切出口（归档不齐 / 归属核验失败 / 资源删除失败 / ns 超时 / 正常完成）
	# 统一清除 secrets/ 与 render/；EXIT trap 兜住 fail() 的中途退出（幂等，显式调用后二次触发为无操作）。
	trap 'down_secret_purge || true' EXIT
	pf_down_quiet
	if [ ! -f "$E2E_ROOT/state.env" ]; then
		echo "E2E_ROOT 无 state.env：无法核对归属，不做任何删除。以下 owner 标记资源可人工核对后清理："
		if [ "$(kubectl config current-context 2>/dev/null || true)" = "$CTX" ]; then
			kubectl --context "$CTX" get ns -l "$OWNER_LABEL_KEY" --no-headers 2>/dev/null || true
		fi
		docker ps -a --filter "label=$OWNER_LABEL_KEY" --format '{{.Names}} {{.Status}}' 2>/dev/null || true
		return 0
	fi
	set -a
	# shellcheck disable=SC1091
	source "$E2E_ROOT/state.env"
	set +a
	# 同 cmd_test：归属参数以 up 时为准
	RUN_ID="$run_id"; NS="$ns"; PEER_NS="$peer_ns"; PROBE_NS="$probe_ns"; REGISTRY_CONTAINER="$registry_container"
	OWNER_LABEL="${OWNER_LABEL_KEY}=${RUN_ID}"  # CLI 侧 key=value；清单里用 {$OWNER_LABEL_KEY: "$RUN_ID"}
	# context 不匹配：不删任何东西、保留 state、非零退出（部分完成的 up 也可能处于该状态）
	if [ -n "${context:-}" ] && [ "$context" != "$CTX" ]; then
		fail "state 属于 context ${context}，当前为 $(kubectl config current-context 2>/dev/null || echo 无) —— 不删任何东西，保留 state.env（切回原 context 后再 down，或人工处理）"
	fi
	archive_evidence
	local archive_ok="${ARCHIVE_COMPLETE:-yes}"
	local reg_action="不存在（无需删除）"
	if docker inspect "$REGISTRY_CONTAINER" >/dev/null 2>&1; then
		require_owned_container "$REGISTRY_CONTAINER"
		docker rm -f "$REGISTRY_CONTAINER" >/dev/null
		reg_action="已删除（docker label 核验后删除：${REGISTRY_CONTAINER}）"
		echo "registry 容器已删除（归属已核验：${REGISTRY_CONTAINER}）"
	fi
	local ns gone i ns_actions=""
	for ns in "$NS" "$PEER_NS" "$PROBE_NS"; do
		if ! k get ns "$ns" >/dev/null 2>&1; then
			ns_actions="${ns_actions} ${ns}=不存在（up 未完成或已删，无需删除）"
			continue
		fi
		require_owned_ns "$ns"
		k delete ns "$ns" --wait=true --timeout=180s >/dev/null || fail "namespace $ns 删除失败（不虚报清理完成）"
		gone="no"
		for i in $(seq 1 60); do
			k get ns "$ns" >/dev/null 2>&1 || { gone="yes"; break; }
			sleep 2
		done
		[ "$gone" = "yes" ] || fail "namespace $ns 删除后 120s 仍未消失（终止条件未达成，不虚报清理完成）"
		ns_actions="${ns_actions} ${ns}=已删除并确认消失"
		echo "namespace 已删除并确认消失：$ns"
	done
	# PV 回收确认（local-path 的 PV 带 claimRef.namespace；有界等待）。查询/解析失败
	# 必须 unknown —— 旧实现的 || echo 0 会把查询失败虚报成「零残留」（W13-r2 问题3）。
	local pv_left="unknown" pv_status="查询失败（unknown，不得视为零残留）" i q
	for i in $(seq 1 30); do
		if q=$(k get pv -o json 2>/dev/null | python3 -c "
import json,sys
d=json.load(sys.stdin)
print(len([p for p in d.get('items',[]) if (p.get('spec',{}).get('claimRef',{}) or {}).get('namespace') in ('${NS}','${PEER_NS}','${PROBE_NS}')]))" 2>/dev/null) && [ -n "$q" ]; then
			pv_left="$q"; pv_status="查询成功"
		else
			pv_left="unknown"; pv_status="查询失败（unknown，不得视为零残留）"
			break
		fi
		[ "$pv_left" = "0" ] && break
		sleep 2
	done
	{
		echo ""
		echo "## 清理确认（down 完成时追加）"
		echo ""
		echo "- 清理时间: $(date -u +%FT%TZ)"
		echo "- namespace:${ns_actions}（删除前均核验 owner 标签 ${OWNER_LABEL}）"
		echo "- registry 容器: ${reg_action}"
		echo "- 关联 PV: ${pv_left} 个（${pv_status}；local-path，Delete 回收）"
		echo "- port-forward 进程: 已停止（down 开始时 kill pid 文件）"
	} >> "$EVIDENCE_DIR/MANIFEST.md"
	# 本地收尾（W13-r3③）：秘密清除在此显式执行（MANIFEST 只记录真实完成的动作；EXIT trap
	# 兜住一切中途 fail 出口）；E2E_ROOT 整体删除仍以归档齐全 + 资源清理成功 + PV 归零为条件。
	local purge_ok="yes" local_fail=""
	down_secret_purge || purge_ok="no"
	if [ "$archive_ok" = "yes" ] && [ "$purge_ok" = "yes" ] && [ "$pv_left" = "0" ]; then
		rm -rf "$E2E_ROOT" 2>/dev/null || local_fail="e2e_root"
	fi
	if [ "$local_fail" = "e2e_root" ]; then
		{
			echo "- 本地临时目录: secrets/、render/ 已删除；E2E_ROOT 删除失败（仍保留，如实报告）"
		} >> "$EVIDENCE_DIR/MANIFEST.md"
		echo "DOWN-PARTIAL：E2E_ROOT 删除失败 —— secrets/、render/ 已删除，E2E_ROOT 保留（仅恢复 state 与脱敏日志，无秘密目录）"
		return 1
	fi
	if [ "$archive_ok" = "yes" ] && [ "$purge_ok" = "yes" ] && [ "$pv_left" = "0" ]; then
		{
			echo "- 本地临时目录: secrets/、render/、E2E_ROOT 已删除（凭据与渲染产物不落仓库）"
		} >> "$EVIDENCE_DIR/MANIFEST.md"
		echo "DOWN-DONE（清理确认已追加到 $EVIDENCE_DIR/MANIFEST.md；secrets/、render/、E2E_ROOT 已删除）"
		return 0
	fi
	if [ "$purge_ok" = "no" ]; then
		{
			echo "- 本地临时目录: 秘密清除失败（secrets/render 仍在 ${E2E_ROOT}）—— 如实报告，未宣称已清除"
		} >> "$EVIDENCE_DIR/MANIFEST.md"
		echo "DOWN-PARTIAL：秘密清除失败 —— 含秘密目录仍在 ${E2E_ROOT}，必须人工处理（归档齐全=${archive_ok}、PV=${pv_left}）"
		return 1
	fi
	{
		echo "- 本地临时目录: secrets/、render/ 已删除（统一收尾）；E2E_ROOT 保留恢复 state（仅 state.env 与脱敏 logs/；归档齐全=${archive_ok}、PV=${pv_left}）—— 可重跑 down 复核"
	} >> "$EVIDENCE_DIR/MANIFEST.md"
	echo "DOWN-PARTIAL：归档齐全=${archive_ok}、PV=${pv_left}（${pv_status}）—— secrets/、render/ 已删除，E2E_ROOT 保留恢复 state（仅 state.env 与脱敏 logs/），可重跑 down"
	return 1
}

case "${1:-}" in
	up)
		mkdir -p "$E2E_ROOT" "$LOG_DIR" "$RENDER_DIR" "$SECRET_DIR"
		write_redact_python
		# W13-r2：采集时即脱敏 —— transcript 经 redact-stream（values.txt 值 → <redacted>）
		# 后落盘；凭据生成前的阶段流里不存在秘密，过滤器对尚无 values.txt 时直通。
		cmd_up 2>&1 | python3 "$E2E_ROOT/redact-stream.py" "$SECRET_DIR/values.txt" | tee "$LOG_DIR/up-transcript.log"
		;;
	test)
		mkdir -p "$E2E_ROOT" "$LOG_DIR" "$SECRET_DIR"
		write_redact_python
		cmd_test 2>&1 | python3 "$E2E_ROOT/redact-stream.py" "$SECRET_DIR/values.txt" | tee "$LOG_DIR/test-transcript.log"
		;;
	down) cmd_down ;;
	*) echo "用法: scripts/k8s-local-e2e.sh up|test|down" >&2; exit 2 ;;
esac
