VERDICT: changes_requested

评审范围：main @ faee0ff 的 W20 未提交改动，重点核验 r6。未修改源码或测试，未重建镜像，未跑全量长测；仓库唯一主动写入为本报告。超大有限预算问题已闭合，常驻组长也消除了原正常退出路径的探测式所有权判断，但新增监督进程的资源收束仍有两个 P2。

## P1

本轮未发现新的 P1 内容绕过或代理崩溃。

## P2

### 1. 单独外杀组长后，后续超时/取消不再收束仍存活的 Git/helper

- 位置：`src/gitproxy/push-gate.ts:378`（`leaderGone` 分支），关联 `:397`、`:432`、`:493`；文档 `docs/implementation/protected-paths-residual.md:61`、`:85`。
- 失败场景：真实 Git/helper 正在等待上游，仅 `/bin/sh` 组长被外部 SIGKILL；Node 回收组长并设置 `leaderGone=true`，Git/helper 仍在原组内、持有 stdout。超时或取消进入 `settle` 时，`killGroup` 只尝试已退出的组长句柄，随后直接返回结果，实际工作进程没有收到终止信号。避免使用失去所有权的旧 PGID 是正确的，但不能因此把失去监督的后代当作已收束。
- 独立真实 HTTP 探针：原生 HTTP 上游挂起 GET，真实 `git ls-remote` 与 remote-http 链到达后仅杀组长 PID **66902**。约 **1126ms** 后执行器返回 `code=-1,timedOut=true`，仍存活 **66903/66904/66905** 三个 Git/helper；Git 已成为 PPID=1 的孤儿，执行器未请求任何组信号。探针随后自行清理，原组剩余成员为 0。
- 最终 Linux 镜像复验：不联网、不挂载、不改镜像，以 Git 临时 alias 启动 `sleep 30` 模拟持管道的工作链。组长 PID=12 被单独 SIGKILL 后，600ms 预算返回 `code=-1,timedOut=true`，Git PID=13、子 shell PID=14、sleep PID=15 仍存活，Git PPID=1。该探针不是内容绕过，也不声称生产已发生外杀事故；它确认 Linux 上同一监督失败分支确实泄漏。
- 影响：这不是仅有措辞偏差；外部终止监督进程后，请求虽释放扫描名额并返回，工作进程仍可能继续占用网络、CPU、文件和目录句柄。文档“组长被外杀立即失败结算”只覆盖写端恰好全关的情况，不能覆盖仍持管道的后代。
- 建议：监督机制必须在组长异常死亡时仍能安全收束真实工作链，同时保留防旧 PGID 复用边界。可由独立监督层持有稳定身份、在完成清理前保留组长回收控制，或采用稳定的请求隔离/回收机制；不能简单删除 `leaderGone` 保护后继续盲杀旧数值。补“仅杀组长、Git/helper 保持存活”的超时和取消回归，核验零后代后再声明资源失败路径闭合。

### 2. 正常结算仍会留下组长新启动的长睡进程（macOS 实测）

- 位置：`src/gitproxy/push-gate.ts:120`，关联 `:384`、`:401`。
- 失败场景：组长发送状态并关闭 stdout/fd3 后，继续通过外部命令 `sleep 86400` 常驻。父进程此时可以立即观察到状态及 EOF 并发整组 SIGKILL；关闭管道后继续 fork 外部 sleep 与组杀存在竞态。等待组长 exit 只能确认组长退出，不能证明新 fork 的成员也被该次组信号覆盖。
- 独立复现：内存包装 spawn 仅记录本调用组长 PID，串行调用真实 `defaultRunGit(['--version'], {timeoutMs:2000,...})` **30 次，30 次均 code=0 且未超时**。等 150ms 后检查这些精确 PGID，仍有 **9 个 PPID=1 的 `sleep 86400`**，例如 PID=67646/PGID=67641、PID=67649/PGID=67647、PID=67652/PGID=67650。探针已逐 PID 清理，复核精确组集合剩余成员为 0。未修改脚本或 mock Git 行为。
- 范围限定：在最终 Linux 控制面镜像内另跑 **40 次**同类真实调用，40 次成功且未见非僵尸残留；本项不据此声称已在 Linux 生产路径复现。macOS 是本仓库实际开发/测试面，当前 POSIX 执行器及“无遗留”验收仍包含此平台。
- 补充证据：本轮正常专项及短探针运行后，相对测试前 ps 快照还新增 **25 个**同形态孤儿 sleep；已按新增精确 PID、PPID=1、完整命令复核并清理。测试前已有 **143 个**同名长睡进程，保持原样，不能把这些存量进程归因于本轮。
- 建议：让组长在宣布 Git 完成后阻塞于无需 fork 的机制，例如父进程持有写端的独立控制管道及 shell 内建 `read`；不要在状态/EOF 可见后继续启动外部常驻进程。补批量正常快速 Git 调用的精确进程组收尾检查，不能仅依赖一次正常调用或只检查 git/mock-model/server 名称。

## 已通过的修复及验证

- `timeout 600 npm run typecheck`：通过。
- `timeout 600 node --test --test-timeout=60000 tests/gitproxy-push-gate.test.ts tests/deploy-manifests.test.ts`：**75 项，74 通过、1 失败**，约49.5秒，自然退出。其中 push-gate **38/38 全通过**：内容检测、异形调用、refspec/SHA/tag、merge、历史新增后删除/修改后还原、stdout 越限、unborn、反斜杠路径、落盘失败、4MiB 畸形 pack/EPIPE、真实 helper 挂起、外杀直接 Git、取消、总预算、fixture 就绪超时均通过。未将套件通过视为所有失败形态的证明。
- 上述唯一失败为 `tests/deploy-manifests.test.ts:1247` 清理 `w12-e2e-41ilQu` 时 ENOTEMPTY。随后只复跑 `--test-name-pattern='production 端到端'`，**1/1 通过**、约1.57秒自然退出。该清理竞态未列为本轮新增源码阻断项；原失败如实保留，四个本轮遗留测试目录已清除。
- round-5 旧 PGID 状态注入复验：内存包装 spawn/kill，组长 exit 后把同数值负 PGID 查询设为可返回“存在”、拦截任何后续致命信号，并追加异步 abort。真实 `git --version` 返回 code=0，退出后 **kill(0) 查询0次、致命组信号0次**。源码已删除探测逻辑；正常 Git 退出时，仍存活的组长确实保持其组身份。未强迫内核实际复用 PID，也不把此探针扩大成任意异常情况下的完整所有权证明；异常死亡的资源缺口见 P2#1。
- 超大预算独立正控：自行构造普通根提交的真实自包含 PACK，原生 HTTP 返回合法 unborn advertisement，首段立即发送、余段延迟80ms，使用默认真实 Git 执行器。省略预算约 **188ms allow**；`totalBudgetMs=4294967296` 约 **176ms allow**；warning 列表为空，扫描临时目录清空。round-5 的预算误拒已闭合。
- shell 审阅：命令参数经 `"$@"` 传递，未拼进脚本文本；limits 先经 Math.floor 数值化，未见参数引号造成的 shell 注入。`<&0` 显式保留异步子命令 stdin，`3<&-` 关闭 Git/helper 的 fd3；真实 pack 回归确认 stdin 可用。`ulimit ... && ... & ... wait` 在设置失败时不启动 Git，wait 回报失败；未发现此链路回归。
- `timeout 600 node --test --test-timeout=60000 --test-name-pattern='控制面镜像内|ulimit' tests/protected-paths-docker.test.ts`：**2/2 通过**，约0.88秒；最终镜像内限额数值、文件越限及设置失败语义均通过。

## 供应链、文档与收尾

- 本机 image inspect、2026-11-12 run-metadata、Trivy Metadata.ImageID 一致：控制面 **sha256:635799d1fd5334f5e0282c3cf6f56379e60fa6dee95f7da508363057c3f33e37**。production-readiness 第19行已同步635799d1；沙箱仍为3970b179…。
- 离线运行现有 image-supply-chain-gate，未传 summary-out：UTC 2026-11-12 **PASS，失败数0、豁免命中4**。未更新漏洞库或重扫，未验证 registry/生产集群；控制面 Git HIGH 仍为跟踪残余。
- 历史41个孤儿 mock 与1个 server 的归因仍写为**未定**，未见重新归因 OrbStack。审批绑定未实现、合法保护内容硬拒、硬链接 FS 面、64 tips 缺对象保守拒绝、单进程限额不等于请求累计配额、集群外部阻塞等残余仍有披露。资源结论应随上述两个 P2 收窄或修复。
- 非阻断文档项：`docs/implementation-progress.json:77` 的 S2 nextTask 仍停留 r5/758d078e，与顶层 `:178` 的 r6/635799d1 不一致，建议同步。
- 所有短容器均 --rm 退出，仅存原有 Kubernetes 容器。HTTP/socket、独立探针目录、本轮新增孤儿与四个测试目录已清理；测试前的存量长睡进程未动。未修改源码、测试或用户未跟踪文件，未提交。
