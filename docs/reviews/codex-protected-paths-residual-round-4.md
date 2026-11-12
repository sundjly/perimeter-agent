VERDICT: changes_requested

评审范围：main @ faee0ff 的 W20 未提交改动，重点为 r4 资源失败路径。只读评审，仓库唯一写入为本报告；未修改源码/测试、未重建镜像、未跑全量长测。round-3 的常规 EPIPE、挂起 helper、客户端取消、有限总预算及 ulimit 单位复现已通过，但以下三项 P2 仍须修复。

## P1

本轮未发现新的 P1 内容绕过或常规畸形 pack 致代理崩溃。

## P2

### 1. 直接 Git 进程先退出时，超时仅销毁管道，跳过仍存活的 helper 进程组

- 位置：`src/gitproxy/push-gate.ts:310`（`killGroup` 的 exitCode/signalCode 早退），关联 `:350` 起的 `killAndFinish`。
- 失败场景：独立创建临时 bare 仓库和真实 HTTP 上游，用默认执行器执行真实 `git fetch`，上游合法 advertisement 后挂起 upload-pack POST。确认 helper 已启动后，探针仅向本次拥有的直接 Git 进程发 SIGKILL，模拟直接子进程异常死亡；未杀其 helper。设 timeoutMs=400，执行器约 **403ms** 返回 timedOut=true，但 `git remote-http`、`git-remote-http`、`git fetch-pack` **三个同组后代仍存活**（观察 PGID=77881，PID=77882/77883/77884）。探针随后逐一清理自有进程。
- 辅助正控：真实 Git alias 启动后台 `sleep 20` 后立即退出，150ms 超时约153ms返回，sleep 仍存活。此 alias 只用于复核执行器机制，不声称代理允许客户端注入 alias。上述主要复现使用真实 HTTP helper，不依赖 alias。
- 根因与影响：直接进程的 exit 不代表整组消失；`killGroup` 正好在这一分支停止发送组信号。`killAndFinish` 发现直接进程已退出后立即 detachStdio 并结算，解决了调用方等待继承管道的问题，却留下 helper、套接字及可能仍进行的对象落盘。异常退出可由外部终止或资源故障触发；本轮未证明普通租户可确定性制造该前置条件，因此列 P2，不上升为内容绕过。文档“helper 孙进程不残留”的无条件结论仍不成立。
- 建议：区分直接子进程退出与自有进程组收束，在异常 exit/超时/取消下继续安全处置仍属本调用的组，并有界确认结果；保留防 PID/PGID 复用误杀的所有权校验，不应只机械删除 exit guard。补“真实 fetch 的直接 Git 先退出、helper 持有管道”的回归，同时检查无后代与调用方按期返回。

### 2. totalBudgetMs 可省略，但 Infinity 被传给 setTimeout，正常 advertisement body 被约 1ms 误拒

- 位置：`src/gitproxy/push-gate.ts:431`、`:507`。
- 失败场景：独立构造真实普通根提交及真实 pack，用原生 fetch 连接本地 HTTP 上游；上游立即发响应头，50ms 后发送完整合法 unborn advertisement。省略接口允许省略的 totalBudgetMs，使用真实默认 Git 执行器，约 **11ms** 返回 reject/git-timeout，并出现 `TimeoutOverflowWarning: Infinity does not fit into a 32-bit signed integer. Timeout duration was set to 1.`；其余输入不变，只加 totalBudgetMs=1000，约 **118ms** 返回 allow。
- 根因与影响：未配置总预算时 deadlineMono 为 Infinity，新增逐 chunk race 把 remainingMs()=Infinity 传入 Node setTimeout，被钳成1ms。默认单次 advertisement 预算本应为10秒。这会误拒正常库级调用；当前服务器路径显式传有限预算，不据此声称生产默认推送全面失败。专项全绿时也已有同类警告，现有 fake body 没有覆盖真实网络延迟。
- 建议：无限总预算时不建立总截止点 race，仍保留 advertisement 单次10秒超时；或明确选择有限且经过校验的缺省总预算。不要将 Infinity 或超出 Node timer 范围的值直接传入 setTimeout。补“省略 totalBudgetMs + 原生慢 body + 真实普通 pack 正常放行”的回归。

### 3. 新代理 fixture 在等待就绪之后才注册清理，启动超时会留下常驻进程并拖住测试退出

- 位置：`tests/gitproxy-push-gate.test.ts:879`、`:894`（startChildProxy）；fixture 为 `tests/fixtures/gitproxy-child.mjs`。
- 失败场景：不改任何仓库文件，通过子进程 NODE_OPTIONS 的内联 preload，仅在 gitproxy-child 中丢弃 stdout 就绪行，模拟进程仍存活但就绪通告缺失。单跑原有进程级畸形 pack 用例，15秒后原测试按“fixture 代理启动超时”失败；**19秒观察时测试 runner 仍未退出，代理 PID=78257 仍在运行**，其 `pg-child-*` 审计目录仍存在。探针在观察后主动杀掉自有测试进程组并删除该目录。
- 根因与影响：await 就绪拒绝后跳过 cleanups.push，文件级 after 没有该 child 或其目录的清理责任。即使断言已失败，也会继续占端口/审计锁并阻止自然退出；若外层随后只终止测试父进程，可能成为孤儿。这是本包新增测试的确定泄漏路径，不能都归为 OrbStack 的中断副作用。该 fixture 不启动 mock-model，不能用它解释早先41个 mock 的具体来源。
- 建议：spawn 后、任何 await 前即登记 child 与目录的清理；就绪成功/失败均解除 timer 与监听，失败路径有界终止并等待退出。新增就绪超时故障验证，确认测试非零自然退出且进程、端口、审计目录均释放。已有 startUpstream 也有类似登记顺序，可一并采用同一简单纪律。

## 已确认修复与验证边界

- `timeout 600 npm run typecheck` 通过。
- `timeout 600 node --test --test-timeout=60000 tests/gitproxy-push-gate.test.ts tests/deploy-manifests.test.ts`：**69/69通过**，约49.4秒。包含独立代理进程级4MiB畸形 pack 回归：403固定失败、index-pack-failed审计、代理仍能服务、暂存目录清空、上游未推进。另独立用默认执行器向真实 index-pack 输入同形态畸形 pack，返回 code=128、timedOut=false，评审进程存活。
- 常规真实 helper 挂起在单调用超时、总预算到期、客户端上传完断开时均通过现有真实链路回归，检查目录和进程释放。服务器 `lifetimeAbort.signal` 传入 scanner，advertisement 与全部 gitCall 均使用该 signal；全寿命 timer 调用同一 abort。尚存的是 P2 #1 的“直接进程已先退出”分支。
- 独立原生 HTTP advertisement body 挂起时，50ms主动取消约 **54ms** 返回 advertisement-fetch-failed；未继续启动扫描 Git。另一独立进程组隔离探针：默认执行器100ms超时约 **104ms** 返回，旁边独立启动、非本调用进程组的 sleep 正控仍存活，随后由探针清理。detached 启动和负 PID 发信号的常规隔离行为正确；本轮未声称穷尽 PID 复用竞态。
- 独立普通根提交 pack + 真实 Git + 50ms慢广告：总预算80ms时约 **83ms**拒绝/git-timeout，1000ms时约118ms正常allow。有限绝对预算已覆盖完整 body 与后续 Git，不再复用响应头时的旧余额；省略预算的回归见 P2 #2。
- 内容专项全部通过：普通 push 放行、保护文件拒绝、异形调用、伪造 remote ref、refspec/--all/SHA/tag、merge、历史新增后删除/修改后还原、完整记录边界 stdout 越限、unborn 首推、反斜杠归一化，以及落盘 open/write 失败清理。本轮未重新独立生成上一轮所有内容探针，结论为源码复核与真实链路专项未见回归，不冒称重做全部红队形态。
- `timeout 600 node --test --test-timeout=60000 --test-name-pattern='控制面镜像内|ulimit' tests/protected-paths-docker.test.ts`：**2/2通过**，最终镜像内限额读回、小文件越限及非法 ulimit 不启动 Git 均通过。另独立短容器 `--rm --network none` 读 `/proc/self/limits`：地址空间 **536870912 bytes**、文件大小 **553648128 bytes**（512MiB+16MiB），对应 `-v 524288`、`-f 1081344`；单位修复正确。代码 `&&` 链与此失败语义一致。

## 今日孤儿进程的归因

本轮开始及专项正常结束后未观察到存活的 mock-model/server 孤儿，且新增 push-gate 套件不启动 mock-model。已有 mock fixtures（例如 `tests/fixtures/durable.ts:17`）在 HEAD 已存在 spawn 后、try/finally 前的启动等待；`tests/protected-paths.test.ts` 的 mock 与清理方式也在 HEAD 已存在，W20没有修改该文件。`tests/demo-e2e.test.ts` 对 mock 的新增改动仅为闸策略接线，其 mock spawn/清理在本包前已存在。bounded runner 的“直接 child exit 已证后停发组信号、residue=unknown”也是未被本包修改的既有策略；中断后不能据此推出整组无后代。

规划方已清理的41个mock与1个server缺少原 PID/PPID/PGID、启动命令及对应测试退出记录，无法从批次时间戳可靠区分具体 fixture 失败与外层测试被打断，更无法证明由 OrbStack 掉线直接造成。应保持**历史个案归因未定**，不要写成运行时事故已定论。与此同时，P2 #3 已独立证明本包新增 fixture 自身存在失败时未收束路径；即便历史mock不是它启动的，也必须修复。

## 供应链与文档

- 2026-11-12 run-metadata、Trivy Metadata.ImageID 与本机只读 docker image inspect 一致：控制面 **sha256:07f23189f079872d0c4d501038461557bb91eadc535661a758fbedeb068b09cf**；沙箱归档维持 **sha256:3970b179ecba534c2773e1f49e3faac0abfef4f89badf524c90a5c7a262158f3**。离线运行现有 image-supply-chain-gate（未提供 summary-out，不写产物），UTC日期2026-11-12：**PASS，失败数0，阻断性豁免命中4**。未更新漏洞库、未重扫、未核验生产集群或registry digest；Git HIGH跟踪项并不等于漏洞已消除。
- 非阻断文档问题：`docs/operations/production-readiness.md:19` 仍称最终控制面身份为 **e90938f7**（r3），应同步为07f23189（r4）；实际归档身份绑定正确，故不据此另列供应链阻断问题。
- `docs/implementation/protected-paths-residual.md:69`、production-readiness第2项、handoff与progress关于“helper孙进程不残留/资源失败路径已闭合”的绝对声明须随 P2 #1 修正。硬链接、审批绑定未实现、通配符保护内容合法push硬拒、解压炸弹/单进程限额非累计配额、生产集群外部阻塞等残余基本如实保留。64 tips超限仍可能因未取入对象而保守拒绝，不仅是“多扫历史”。

资源收尾：所有独立HTTP上游、自有Git/helper/sleep、故障注入测试进程组与本轮临时目录已收束；启动超时探针遗留的pg-child目录由评审单独清理。短容器均--rm，未留下本轮容器或监听，未处理用户存量Kubernetes容器或其他存量目录。正常专项71项全绿与故障注入的预期失败分开记录；未把后者计作正常回归通过。
