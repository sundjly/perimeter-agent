#!/bin/sh
# 控制面统一入口：perimeter-entrypoint gateway|modelgw|gitproxy。
# K8s Deployment 用 args 指定角色；本地 docker 冒烟同理（docs/operations/deployment.md §5）。
set -eu

case "${1:-gateway}" in
gateway)
	# kubectl 二进制只认 kubeconfig，不会自动用 in-cluster SA 凭据。Pod 里有
	# projected SA 文件时（仅 gateway Pod 显式 automountServiceAccountToken: true）
	# 引导一份最小 kubeconfig 到 $HOME（清单里 HOME 挂 emptyDir；token 用 tokenFile
	# 引用，不落副本）。本地 docker 冒烟没有 SA 文件 → 跳过。
	# RBAC 见 deploy/control-plane.yaml 的 Role perimeter-sandbox-pods。
	sa=/var/run/secrets/kubernetes.io/serviceaccount
	if [ -f "$sa/token" ]; then
		home="${HOME:-/home/perimeter}"
		mkdir -p "$home/.kube"
		cat > "$home/.kube/config" <<EOF
apiVersion: v1
kind: Config
clusters:
- cluster:
    certificate-authority: $sa/ca.crt
    server: https://${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT}
  name: in-cluster
contexts:
- context:
    cluster: in-cluster
    namespace: $(cat "$sa/namespace")
    user: perimeter-gateway
  name: in-cluster
current-context: in-cluster
users:
- name: perimeter-gateway
  user:
    tokenFile: $sa/token
EOF
	fi
	exec node /opt/perimeter/src/gateway/server.ts
	;;
modelgw) exec node /opt/perimeter/src/modelgw/server.ts ;;
gitproxy) exec node /opt/perimeter/src/gitproxy/server.ts ;;
*) echo "用法: perimeter-entrypoint gateway|modelgw|gitproxy" >&2; exit 2 ;;
esac
