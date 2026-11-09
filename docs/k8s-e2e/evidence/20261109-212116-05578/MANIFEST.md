# k8s-e2e 证据归档（W16 sandbox-workspace-pvc）

- run_id: `20261109-212116-05578`
- 归档时间: 2026-11-09T13:31:37Z
- kubectl: Client Version: v1.37.2；集群 kubelet: v1.36.5+orb1；context: orbstack
- control-plane 镜像: localhost:5000/perimeter-control-plane@sha256:73f82432e2ffe19e5c64e5c80fecb49eb338c472a310d6fc3ed47e15d3c70a13
- sandbox 镜像: localhost:5000/perimeter-sandbox@sha256:f10a7040595f0d7fb08632f6f7a0bf5b29bc3c7d1506011ba091a488ab3f4f01
- runtime_mode / ns / IP / 端点 / stage：见 state.env.archive（随 state.env 拷贝）
- 证据齐全: yes
- 在档文件: logs/up-transcript.log logs/test-transcript.log logs/netpol.txt logs/driver-phase1-attempt1.json logs/audit-verify.out logs/sandbox-pod.json logs/ns-pods.txt logs/w16-pvc.json logs/w16-unpushed.txt logs/w16-pvc-meta.txt logs/w16-clone-baseline.txt logs/w16-unpushed-after.txt logs/w16-reuse-log.txt logs/w16-erofs-after.err logs/w16-idle-pvc.txt logs/w16-gitconfig-safe.txt logs/w16-git-first.txt logs/w16-origin-url.txt logs/w16-git-reuse.txt logs/w16-end-pvc.txt logs/w16-end-audit.txt logs/w16-end-marker.txt logs/driver-end-attempt1.json logs/driver-endcheck-attempt1.json logs/drill-transcript.log logs/drill-audit-pre.json logs/drill-audit-post.json logs/drill-workspace-hash-pre.txt logs/drill-workspace-hash-post.txt logs/drill-workspace-hash.diff logs/drill-backup.log logs/drill-backup-guard.log logs/drill-restore.log logs/drill-restore-negctl.log logs/driver-phase2-drill-attempt1.json
- 命令与退出码：logs/up-transcript.log、logs/test-transcript.log（采集时已按 values.txt 脱敏；含每条断言 PASS/FAIL、protect-*.err 写探针 stderr、driver 逐 attempt json）
- 备份→恢复演练（W15 drill）：logs/drill-*.log（备份/恢复/两个负控 Job 日志）、drill-workspace-hash-pre/post.txt（切换前后逐文件 sha256，diff 空=逐一一致）、drill-audit-pre/post.json（备份前/切换后 audit-verify 输出，含 lastSeq/链头）、driver-phase2-drill-attempt*.json（切换后 durable 会话恢复）
- 脱敏：采集时流式替换（redact-stream.py）+ 归档后全目录替换，终检结果见 down 输出；secrets/ 与 render/ 不归档
- 断言明细引用：docs/implementation/k8s-e2e.md 修复轮 r1/r2/r3 节

## 清理确认（down 完成时追加）

- 清理时间: 2026-11-09T13:33:18Z
- namespace: perimeter-e2e-20261109-212116-05578=已删除并确认消失 perimeter-e2e-peer-20261109-212116-05578=已删除并确认消失 perimeter-e2e-probe-20261109-212116-05578=已删除并确认消失（删除前均核验 owner 标签 perimeter.dev/e2e-run=20261109-212116-05578）
- registry 容器: 已删除（docker label 核验后删除：perimeter-e2e-registry-20261109-212116-05578）
- 关联 PV: 0 个（查询成功；local-path，Delete 回收）
- port-forward 进程: 已停止（down 开始时 kill pid 文件）
- 本地临时目录: secrets/、render/、E2E_ROOT 已删除（凭据与渲染产物不落仓库）
