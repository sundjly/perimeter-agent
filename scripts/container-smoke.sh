#!/usr/bin/env bash
# W12-r3 控制面容器冒烟（可复跑）：一个镜像三入口（gateway/modelgw/gitproxy）。
#
# 用法：scripts/container-smoke.sh [镜像名]      # 缺省 perimeter-control-plane:smoke
#
# 覆盖（对应 docs/operations/deployment.md §5，结果记录在 docs/implementation/prod-deploy.md r3 节）：
#   ⓪ 构建期 pi-env 补丁的容器内核验（verifyPiEnvPatchInstalled 同口径）
#   ① gateway demo（restricted 等价约束）就绪：/livez、/readyz = 200
#   ② 崩溃证据链：容器外 docker kill --signal=KILL → State.Status=exited、ExitCode=137 →
#      docker start 同一容器 → StartedAt 已变化、hostname 不变、主进程 PID=1（node）→ readyz=200
#   ③ SIGTERM 有界退出：exit 0
#   ④ 同卷 stop→start 健康检查（gateway）
#   ⑤ production 负控（在卷清理前运行，卷属主已初始化）：缺必要配置 → fail-closed exit 1
#   ⑥ 并发存活：两容器真同时启动（后台并发）→ 恰一个就绪；若都失败，按序 docker start
#      直到恰一个就绪（互斥 ≠ 存活：都失败后的恢复路径要观测，不加无限重试掩盖）
#   ⑦ modelgw：就绪、healthz 反映审计健康（删锁文件 → 503）、SIGTERM exit 0、同卷 start→200、
#      production 负控：缺持久账本 → fail-closed exit 1（配置类别，非权限/锁类别）
#   ⑧ gitproxy：就绪、SIGTERM exit 0、同卷 start→200、
#      production 负控：缺 registry → fail-closed exit 1（配置类别，非权限/锁类别）
#
# W12-r4：所有 wait_http/http_status 等可失败命令一律先独立赋值（set -e 即退出）再 echo，
# 杜绝「echo "x=$(wait_http …)"」把非零退出码吞在命令替换里、失败后仍打 SMOKE-PASS。
#
# 敏感值全部是明显的测试占位（REPLACE-*），不得使用生产凭据。
set -euo pipefail

IMAGE="${1:-perimeter-control-plane:smoke}"
CTR_ROOT=/var/lib/perimeter
# 容器 run 的公共参数（restricted 等价约束 + 卷挂载），所有 run 复用同一组变量
SEC_ARGS=(--user 10001:10001 --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m
	--cap-drop ALL --security-opt no-new-privileges)
GW_ENV=(-e PERIMETER_MODE=demo
	-e PERIMETER_AUDIT_FILE="$CTR_ROOT/audit/gateway.jsonl"
	-e PERIMETER_WORKSPACES="$CTR_ROOT/workspaces")

fail() { echo "SMOKE-FAIL: $*" >&2; exit 1; }
say() { echo "=== $*"; }

# 就绪等待：容器内 node fetch（demo 绑回环，探活走 docker exec），40×0.5s
wait_http() { # <容器名> <端口> <路径> [Host 头]
	local name=$1
	local port=$2
	local path=$3
	local host=${4:-127.0.0.1:$port} # 拆开声明：同一 local 行内引用同行变量在 set -u 下不可靠
	local i code
	for i in $(seq 1 40); do
		code=$(docker exec "$name" node --input-type=module -e "
			const r = await fetch('http://127.0.0.1:${port}${path}', { headers: { host: '${host}' } });
			console.log(r.status);" 2>/dev/null || true)
		[ "$code" = "200" ] && { echo "$code"; return 0; }
		sleep 0.5
	done
	fail "$name $path 未就绪（最后状态码：${code:-无}）"
}

http_status() { # <容器名> <端口> <路径> [Host 头]
	docker exec "$1" node --input-type=module -e "
		const r = await fetch('http://127.0.0.1:${2}${3}', { headers: { host: '${4:-127.0.0.1:${2}}' } });
		console.log(r.status);"
}

cleanup() {
	docker rm -f w12-smoke-gw w12-smoke-gwB w12-smoke-mgw w12-smoke-gpx >/dev/null 2>&1 || true
	docker volume rm -f w12-smoke-vol w12-smoke-mvol w12-smoke-gvol >/dev/null 2>&1 || true
}
trap cleanup EXIT

say "⓪ 镜像内 pi-env 补丁核验（verifyPiEnvPatchInstalled 同口径）"
patch_kind=$(docker run --rm --entrypoint node "$IMAGE" --input-type=module -e "
	const m = await import('/opt/perimeter/src/runtime/pi-env-patch.ts');
	const s = m.verifyPiEnvPatchInstalled();
	console.log(s.kind);
	if (s.kind !== 'patched') process.exit(1);")
[ "$patch_kind" = "patched" ] || fail "pi-env 补丁核验失败：$patch_kind"
echo "patch=$patch_kind"

# ── gateway ────────────────────────────────────────────────
say "① 卷属主初始化 + gateway demo 启动到就绪"
docker volume rm -f w12-smoke-vol >/dev/null
docker volume create w12-smoke-vol >/dev/null
docker run --rm -u 0 -v w12-smoke-vol:$CTR_ROOT --entrypoint sh "$IMAGE" \
	-c "mkdir -p $CTR_ROOT/audit $CTR_ROOT/workspaces && chown -R 10001:10001 $CTR_ROOT" >/dev/null
docker rm -f w12-smoke-gw >/dev/null 2>&1 || true
docker run -d --name w12-smoke-gw "${SEC_ARGS[@]}" -v w12-smoke-vol:$CTR_ROOT \
	"${GW_ENV[@]}" "$IMAGE" gateway >/dev/null
# W12-r4：先独立赋值（失败即退出，set -e 生效），再 echo —— 命令替换写在 echo 里会吞掉非零退出码
livez=$(wait_http w12-smoke-gw 8787 /livez)
readyz=$(wait_http w12-smoke-gw 8787 /readyz)
echo "livez=$livez readyz=$readyz"

say "② 崩溃证据链：容器外 docker kill --signal=KILL → exited/137 → start 同一容器 → 自动恢复"
started_at_1=$(docker inspect -f '{{.State.StartedAt}}' w12-smoke-gw)
hostname_1=$(docker exec w12-smoke-gw hostname)
docker kill --signal=KILL w12-smoke-gw >/dev/null
sleep 1
state=$(docker inspect -f '{{.State.Status}}' w12-smoke-gw)
exit_code=$(docker inspect -f '{{.State.ExitCode}}' w12-smoke-gw)
[ "$state" = "exited" ] || fail "kill -9 后 State.Status=${state}（应为 exited）"
[ "$exit_code" = "137" ] || fail "kill -9 后 ExitCode=${exit_code}（应为 137）"
docker start w12-smoke-gw >/dev/null
sleep 2
started_at_2=$(docker inspect -f '{{.State.StartedAt}}' w12-smoke-gw)
hostname_2=$(docker exec w12-smoke-gw hostname)
pid1_comm=$(docker exec w12-smoke-gw sh -c 'cat /proc/1/comm')
[ "$started_at_2" != "$started_at_1" ] || fail "docker start 后 StartedAt 未变化（进程可能未真正重启）"
[ "$hostname_2" = "$hostname_1" ] || fail "hostname 变化：$hostname_1 → $hostname_2"
[ "$pid1_comm" = "node" ] || fail "容器内 PID 1 不是 node：$pid1_comm"
crash_readyz=$(wait_http w12-smoke-gw 8787 /readyz)
echo "status=$state exit=$exit_code startedAt_changed=yes hostname=$hostname_2 pid1=$pid1_comm readyz=$crash_readyz"

say "③④ SIGTERM 有界退出（exit 0）→ 同卷 docker start 再次就绪"
docker stop -t 65 w12-smoke-gw >/dev/null
sig_code=$(docker inspect -f '{{.State.ExitCode}}' w12-smoke-gw)
[ "$sig_code" = "0" ] || fail "SIGTERM 退出码=${sig_code}（应为 0）"
docker start w12-smoke-gw >/dev/null
restart_readyz=$(wait_http w12-smoke-gw 8787 /readyz)
echo "sigterm_exit=$sig_code restart_readyz=$restart_readyz"

say "⑤ production 负控（缺必要配置 → fail-closed；在卷清理前运行，卷属主已在位）"
set +e
neg_out=$(docker run --rm "${SEC_ARGS[@]}" -v w12-smoke-vol:$CTR_ROOT \
	-e PERIMETER_MODE=production \
	-e PERIMETER_AUDIT_FILE="$CTR_ROOT/audit/neg.jsonl" \
	-e PERIMETER_WORKSPACES="$CTR_ROOT/workspaces" \
	"$IMAGE" gateway 2>&1)
neg_code=$?
set -e
echo "exit=$neg_code error=$(echo "$neg_out" | grep -m1 'PERIMETER_GROUP_SCOPES' || true)"
[ "$neg_code" = "1" ] || fail "production 负控退出码=${neg_code}（应为 1）"
echo "$neg_out" | grep -q "PERIMETER_GROUP_SCOPES" || fail "负控未报出缺 PERIMETER_GROUP_SCOPES（fail-closed 类别缺失）"

say "⑥ 并发存活：两容器真同时启动（后台并发）→ 恰一个就绪；都失败则按序 start 直到恰一个就绪"
docker rm -f w12-smoke-gw w12-smoke-gwB >/dev/null 2>&1 || true
docker run -d --name w12-smoke-gw "${SEC_ARGS[@]}" -v w12-smoke-vol:$CTR_ROOT \
	"${GW_ENV[@]}" "$IMAGE" gateway >/dev/null &
p1=$!
docker run -d --name w12-smoke-gwB "${SEC_ARGS[@]}" -v w12-smoke-vol:$CTR_ROOT \
	"${GW_ENV[@]}" "$IMAGE" gateway >/dev/null &
p2=$!
wait "$p1" "$p2"
sleep 3
ready_count() {
	local n=0 c
	for c in w12-smoke-gw w12-smoke-gwB; do
		if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null || echo false)" = "true" ] \
			&& [ "$(http_status "$c" 8787 /readyz 2>/dev/null || echo 0)" = "200" ]; then n=$((n+1)); fi
	done
	echo "$n"
}
# 并发窗口后若两个都退出（瞬时竞争两方都 BUSY 是安全方向），按序重启直到恰一个就绪；
# 有界重试是恢复手段不是掩盖：每一轮都断言「至多一个就绪」（互斥）
for attempt in 1 2 3; do
	n=$(ready_count)
	[ "$n" -le 1 ] || fail "出现两个同时就绪（互斥被破坏）"
	[ "$n" = "1" ] && break
	for c in w12-smoke-gw w12-smoke-gwB; do
		[ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null || echo false)" = "false" ] && docker start "$c" >/dev/null 2>&1 || true
	done
	sleep 3
done
n=$(ready_count)
[ "$n" = "1" ] || fail "并发启动后既无两个就绪也无一个就绪(n=${n})"
states=""
for c in w12-smoke-gw w12-smoke-gwB; do
	states+="$(docker inspect -f '{{.Name}} {{.State.Status}} (exit {{.State.ExitCode}}); ' "$c" 2>/dev/null)"
done
echo "ready=$n $states"
# 诊断：输家（ BUSY 拒启）日志。两个都查 —— 赢家可能是任一容器（r4 勘误：原只查 gwB）
for c in w12-smoke-gw w12-smoke-gwB; do
	docker logs "$c" 2>&1 | grep -o "由其他活实例持有.*拒绝启动" | head -1 || true
done

# ── modelgw ────────────────────────────────────────────────
say "⑦ modelgw：就绪、healthz 反映审计健康（删锁文件 → 503）、SIGTERM exit 0、同卷 start → 200"
docker volume rm -f w12-smoke-mvol >/dev/null
docker volume create w12-smoke-mvol >/dev/null
docker run --rm -u 0 -v w12-smoke-mvol:$CTR_ROOT --entrypoint sh "$IMAGE" \
	-c "mkdir -p $CTR_ROOT/audit && chown -R 10001:10001 $CTR_ROOT" >/dev/null
docker rm -f w12-smoke-mgw >/dev/null 2>&1 || true
docker run -d --name w12-smoke-mgw "${SEC_ARGS[@]}" -v w12-smoke-mvol:$CTR_ROOT \
	-e PERIMETER_MODE=demo \
	-e PERIMETER_MODELGW_TOKEN=REPLACE-MODELGW-TOKEN \
	-e PERIMETER_MODELGW_UPSTREAMS='[{"id":"smoke","baseUrl":"http://127.0.0.1:9/v1","apiKey":"REPLACE-UPSTREAM-KEY"}]' \
	-e PERIMETER_MODELGW_EGRESS_ALLOWLIST=127.0.0.1 \
	-e PERIMETER_MODELGW_AUDIT_FILE="$CTR_ROOT/audit/modelgw.jsonl" \
	"$IMAGE" modelgw >/dev/null
mgw_healthz=$(wait_http w12-smoke-mgw 8080 /healthz)
echo "healthz=$mgw_healthz"
docker exec w12-smoke-mgw rm "$CTR_ROOT/audit/modelgw.jsonl.lock.sqlite"
sleep 0.5
hz=$(http_status w12-smoke-mgw 8080 /healthz)
[ "$hz" = "503" ] || fail "删除审计锁文件后 healthz=${hz}（应为 503，审计失锁必须摘流）"
echo "lock_removed_healthz=$hz"
docker stop -t 15 w12-smoke-mgw >/dev/null
mgw_sig=$(docker inspect -f '{{.State.ExitCode}}' w12-smoke-mgw)
[ "$mgw_sig" = "0" ] || fail "modelgw SIGTERM 退出码=${mgw_sig}（应为 0）"
docker start w12-smoke-mgw >/dev/null
mgw_restart_healthz=$(wait_http w12-smoke-mgw 8080 /healthz)
echo "sigterm_exit=$mgw_sig restart_healthz=$mgw_restart_healthz"

say "⑦p modelgw production 负控：缺持久账本 → fail-closed（配置错误不得被权限/活锁错误遮蔽：审计路径独立于服务实例）"
set +e
mgw_neg_out=$(docker run --rm "${SEC_ARGS[@]}" -v w12-smoke-mvol:$CTR_ROOT \
	-e PERIMETER_MODE=production \
	-e PERIMETER_MODELGW_TOKEN=REPLACE-MODELGW-TOKEN \
	-e PERIMETER_MODELGW_UPSTREAMS='[{"id":"smoke","baseUrl":"http://127.0.0.1:9/v1","apiKey":"REPLACE-UPSTREAM-KEY"}]' \
	-e PERIMETER_MODELGW_EGRESS_ALLOWLIST=127.0.0.1 \
	-e PERIMETER_MODELGW_AUDIT_FILE="$CTR_ROOT/audit/neg-mgw.jsonl" \
	"$IMAGE" modelgw 2>&1)
mgw_neg_code=$?
set -e
[ "$mgw_neg_code" = "1" ] || fail "modelgw production 负控退出码=${mgw_neg_code}（应为 1）"
echo "$mgw_neg_out" | grep -q "缺少环境变量 PERIMETER_MODELGW_LEDGER_FILE" \
	|| fail "modelgw 负控未报出配置类别错误（不应是权限/锁类别）：$(echo "$mgw_neg_out" | tail -2)"
echo "modelgw_neg_exit=$mgw_neg_code error=缺少环境变量 PERIMETER_MODELGW_LEDGER_FILE"

# ── gitproxy ───────────────────────────────────────────────
say "⑧ gitproxy：就绪、SIGTERM exit 0、同卷 start → 200"
docker volume rm -f w12-smoke-gvol >/dev/null
docker volume create w12-smoke-gvol >/dev/null
docker run --rm -u 0 -v w12-smoke-gvol:$CTR_ROOT --entrypoint sh "$IMAGE" \
	-c "mkdir -p $CTR_ROOT/audit && chown -R 10001:10001 $CTR_ROOT" >/dev/null
docker rm -f w12-smoke-gpx >/dev/null 2>&1 || true
docker run -d --name w12-smoke-gpx "${SEC_ARGS[@]}" -v w12-smoke-gvol:$CTR_ROOT \
	-e PERIMETER_MODE=demo \
	-e PERIMETER_GITPROXY_MASTER_KEY=$(printf 'REPLACE-MASTER-K%.0s' {1..8}) \
	-e PERIMETER_GITPROXY_REPOS='[{"name":"x.test/y.git","upstream":"http://127.0.0.1:9/x.git","token":"REPLACE-UPSTREAM-GIT-TOKEN"}]' \
	-e PERIMETER_GITPROXY_LEGACY_TOKEN=REPLACE-LEGACY-TOKEN \
	-e PERIMETER_GITPROXY_AUDIT_FILE="$CTR_ROOT/audit/gitproxy.jsonl" \
	-e PERIMETER_GITPROXY_POLICY_FILE=/opt/perimeter/config/policy.yaml \
	"$IMAGE" gitproxy >/dev/null
gpx_healthz=$(wait_http w12-smoke-gpx 8080 /healthz)
echo "healthz=$gpx_healthz"
docker stop -t 15 w12-smoke-gpx >/dev/null
gpx_sig=$(docker inspect -f '{{.State.ExitCode}}' w12-smoke-gpx)
[ "$gpx_sig" = "0" ] || fail "gitproxy SIGTERM 退出码=${gpx_sig}（应为 0）"
docker start w12-smoke-gpx >/dev/null
gpx_restart_healthz=$(wait_http w12-smoke-gpx 8080 /healthz)
echo "sigterm_exit=$gpx_sig restart_healthz=$gpx_restart_healthz"

say "⑧p gitproxy production 负控：缺 registry → fail-closed（配置错误不得被权限/活锁错误遮蔽：审计路径独立于服务实例）"
set +e
gpx_neg_out=$(docker run --rm "${SEC_ARGS[@]}" -v w12-smoke-gvol:$CTR_ROOT \
	-e PERIMETER_MODE=production \
	-e PERIMETER_GITPROXY_MASTER_KEY=$(printf 'REPLACE-MASTER-K%.0s' {1..8}) \
	-e PERIMETER_GITPROXY_REPOS='[{"name":"x.test/y.git","upstream":"http://127.0.0.1:9/x.git","token":"REPLACE-UPSTREAM-GIT-TOKEN"}]' \
	-e PERIMETER_GITPROXY_AUDIT_FILE="$CTR_ROOT/audit/neg-gpx.jsonl" \
	"$IMAGE" gitproxy 2>&1)
gpx_neg_code=$?
set -e
[ "$gpx_neg_code" = "1" ] || fail "gitproxy production 负控退出码=${gpx_neg_code}（应为 1）"
echo "$gpx_neg_out" | grep -q "缺少环境变量 PERIMETER_GITPROXY_REGISTRY_URL" \
	|| fail "gitproxy 负控未报出配置类别错误（不应是权限/锁类别）：$(echo "$gpx_neg_out" | tail -2)"
echo "gitproxy_neg_exit=$gpx_neg_code error=缺少环境变量 PERIMETER_GITPROXY_REGISTRY_URL"

say "SMOKE-PASS 全部通过（镜像：${IMAGE}）"
