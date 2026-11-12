VERDICT: changes_requested

评审范围：main @ faee0ff 的 W20 未提交改动，重点核验 r5。只读评审，仓库唯一写入为本报告；未修改源码或测试、未重建镜像、未跑全量长测。round-4 三项失败形态本轮均已通过独立复验，但所有权校验仍有缺口，超大有限预算也仍会溢出。

## P1

本轮未发现新的 P1 内容绕过或畸形 pack 致代理崩溃。

## P2

### 1. kill(-pgid, 0) 仅证明组存在，不能证明已退出子进程的旧 PGID 仍属于本调用

- 位置：`src/gitproxy/push-gate.ts:335`，关联 `:330`、`:437` 的退出后探测/组杀路径。
- 失败场景：直接 Git 已退出并被 Node 回收，其原组最后一个成员也已退出；在 close 回调或后续超时处理前，系统将该数值 PID/PGID 分配给另一个同 UID 的进程组。当前代码查询旧数值时返回存在，随即向新组发送 SIGKILL。正常 close 也新加了这一分支，所以不局限于挂起 helper 的超时路径。组非空期间不会复用，并不能证明两次观察之间原组一直非空；探测成功也无法区分新旧组。探测与发信号之间另有竞态。
- 独立验证：不修改文件，内存包装 child_process.spawn 并同步内建 ESM 导出，在真实 `git --version` 的 exit 事件后，注入“旧数值 PGID 已被另一组占用”的系统调用返回值。拦截信号而不实际杀任何外组，观察到执行器先对旧数值发信号 0，再请求 SIGKILL，最终仍返回 code=0。此验证证明实现对复用状态没有区分能力；**未声称实测迫使内核复用 PID，亦未观察到真实误杀事故**。普通不相关进程组未被杀的正控不能覆盖相同数值的复用。
- 影响：少见的进程号复用窗口可终止同用户的其他请求或服务，违反本轮明确要求的防误杀边界。`docs/implementation/protected-paths-residual.md:39` 与源码“探测即所有权校验、不误杀他组”的声明不成立。
- 建议：让组身份在整个可发信号窗口内持续受本调用持有，例如由受控的常驻组长/监督进程维持组生命周期，完成收束后解除旧组身份；或采用具有稳定身份的隔离/监督机制。仅追加一次 kill(0)、记录旧 PGID 或缩短轮询间隔都不能补足所有权证明。补旧组已消失、同数值代表外组时绝不发致命信号的故障验证，同时保留真实 helper 收束回归；文档同步删除当前无依据的防复用保证。

### 2. 只排除了 Infinity，超大有限 totalBudgetMs 仍被 setTimeout 钳成 1ms

- 位置：`src/gitproxy/push-gate.ts:555`、`:561`。
- 失败场景：接口未限定 totalBudgetMs 上限。独立生成普通根提交及真实自包含 pack，原生 HTTP 上游立即发送合法 unborn advertisement 的首段，80ms 后发完，使用真实默认 Git 执行器。省略预算时约 **161ms allow**、无警告；其余输入相同，仅传 `totalBudgetMs=4294967296`，约 **4ms reject/git-timeout**，产生两条 `TimeoutOverflowWarning: 4294967294 does not fit into a 32-bit signed integer`。更宽松的总预算反而立即失败。
- 根因与影响：Number.isFinite 不能保证值落在 Node 定时器范围；逐 chunk race 仍直接使用 remainingMs。r5 brief 明确要求“不把 Infinity/超 2^31-1 的值传 setTimeout”，后半项未完成。这是库接口的边界误拒；服务器路径有较小的有限寿命上限，本轮不据此声称生产默认推送受影响。
- 建议：body 等待定时器使用广告剩余单次预算与总剩余预算的较小值，或对超大有限预算安全分段/钳制定时器；如选择限制输入，应明确验证并拒绝非法配置，不能以警告后约1ms超时替代。补超大有限预算 + 原生慢 body 正控。

## 已通过的修复及验证

- `timeout 600 npm run typecheck`：通过。
- `timeout 600 node --test --test-timeout=60000 tests/gitproxy-push-gate.test.ts tests/deploy-manifests.test.ts`：**72/72通过**，约49.4秒，runner自然退出。包含内容检测、普通 push、异形调用、refspec/SHA/tag、merge、历史新增后删除/修改后还原、stdout越限、unborn首推、反斜杠路径、落盘失败、进程级4MiB畸形pack/EPIPE、真实helper挂起、取消及有限总预算回归。未重新独立生成此前所有内容红队探针，不将套件通过描述为穷尽证明。
- round-4 P2#1 独立真实链路：本地HTTP上游发合法 advertisement 并挂起 upload-pack POST，确认POST到达后只外杀本调用直接Git；单调用600ms超时，约 **806ms** 完成观察，timedOut=true，原PGID下 **零后代**。这项实际泄漏形态已修复，尚存问题是上述所有权边界。
- round-4 P2#2 独立真实链路：省略 totalBudgetMs，普通真实pack + 80ms慢广告约 **189ms allow**，无 TimeoutOverflowWarning；后续使用正确 refname 的对照再次得到161ms allow。省略预算的误拒已修复，超大有限值另见P2#2。
- round-4 P2#3 独立故障注入：通过 NODE_OPTIONS 的 data URL preload，仅在gitproxy-child中吞掉stdout就绪行；单跑原有进程级畸形pack用例，约 **15.34秒** 以code=1 **自然退出**，错误为fixture代理启动超时，新增pg-child目录为0。未由外层强杀测试。源码确认startChildProxy和startUpstream均在任何await前登记release，失败先释放再reject。此预期失败与72项正常回归分开记录。
- settleTimer：源码不再创建占位定时器，finish清除现有timer、groupPoll与settleTimer；专项、真实外杀探针、退出后复用状态注入及fixture故障runner均自然退出，未复现常驻定时器泄漏。close在killReason已置定时可以直接finish，故文档不宜将“直接进程已退且组消失”描述为每个返回都已确认的硬条件；现有代码也明确有1秒兜底。
- `timeout 600 node --test --test-timeout=60000 --test-name-pattern='控制面镜像内|ulimit' tests/protected-paths-docker.test.ts`：**2/2通过**，约0.87秒；最终镜像内限额读回、小文件越限及ulimit失败不启动Git均通过。未重跑完整Docker红队套件。

## 供应链、文档与残余

- 本机只读docker image inspect、2026-11-12 run-metadata及Trivy Metadata.ImageID一致：控制面 **sha256:758d078e9855d46a9dabce79ea417f5aa9a9da78796cf137288d4f63ab1c4db1**。production-readiness第19行已同步758d078e；沙箱归档为3970b179…。
- 离线运行现有image-supply-chain-gate，未传summary-out：UTC 2026-11-12 **PASS，失败数0，豁免命中4**。未更新漏洞库或重扫，未验证registry/生产集群；控制面Git HIGH仍为跟踪项，不能理解为漏洞已修复。
- 历史41个mock与1个server的归因已明确写为**未定**；64 tips超限可能因未取入对象而保守拒绝已补齐。硬链接、审批绑定未实现、合法保护内容硬拒、单进程限额不等于请求累计配额、生产集群外部阻塞等残余基本如实保留。主要夸大点仍为P2#1中的所有权保证，应随代码修复同步调整progress/handoff和实现文档。

资源收尾：本轮HTTP上游、socket、自有Git/helper、故障注入runner及临时目录已释放；最终ps未见mock-model、gitproxy-child、gitproxy server或remote-http残留。两类独立探针临时目录前缀检查为空；fixture超时探针无新增审计目录。短测试容器均已退出，仅存用户原有Kubernetes容器；未清理用户存量资源。除本报告外未主动写入仓库文件。
