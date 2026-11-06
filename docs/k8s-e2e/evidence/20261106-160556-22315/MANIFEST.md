# W13 k8s-e2e 证据归档（W13-r3）

- run_id: `20261106-160556-22315`
- 归档时间: 2026-11-06T08:07:52Z
- kubectl: Client Version: v1.37.2；集群 kubelet: v1.36.5+orb1；context: orbstack
- control-plane 镜像: localhost:5000/perimeter-control-plane@sha256:4a588fdd9f4d53756a076a635a440661d95a84ee84bf7a5fe9a68f4dddf39d67
- sandbox 镜像: localhost:5000/perimeter-sandbox@sha256:07107b255876d9090221939e95ca93d9bfb08cc9ca4b166a912660e2241b9dc5
- runtime_mode / ns / IP / 端点 / stage：见 state.env.archive（随 state.env 拷贝）
- 证据齐全: yes
- 在档文件: logs/up-transcript.log logs/test-transcript.log logs/netpol.txt logs/driver-phase1-attempt1.json logs/audit-verify.out logs/sandbox-pod.json logs/ns-pods.txt
- 命令与退出码：logs/up-transcript.log、logs/test-transcript.log（采集时已按 values.txt 脱敏；含每条断言 PASS/FAIL、protect-*.err 写探针 stderr、driver 逐 attempt json）
- 脱敏：采集时流式替换（redact-stream.py）+ 归档后全目录替换，终检结果见 down 输出；secrets/ 与 render/ 不归档
- 断言明细引用：docs/implementation/k8s-e2e.md 修复轮 r1/r2/r3 节

## 清理确认（down 完成时追加）

- 清理时间: 2026-11-06T08:09:29Z
- namespace: perimeter-e2e-20261106-160556-22315=已删除并确认消失 perimeter-e2e-peer-20261106-160556-22315=已删除并确认消失 perimeter-e2e-probe-20261106-160556-22315=已删除并确认消失（删除前均核验 owner 标签 perimeter.dev/e2e-run=20261106-160556-22315）
- registry 容器: 已删除（docker label 核验后删除：perimeter-e2e-registry-20261106-160556-22315）
- 关联 PV: 0 个（查询成功；local-path，Delete 回收）
- port-forward 进程: 已停止（down 开始时 kill pid 文件）
- 本地临时目录: secrets/、render/、E2E_ROOT 已删除（凭据与渲染产物不落仓库）
