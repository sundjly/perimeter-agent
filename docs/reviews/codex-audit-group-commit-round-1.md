VERDICT: changes_requested

# W23 audit-group-commit 第一轮评审

基点：b11e7c4，评审当前未提交改动。仅写本报告，未修改源码、测试或既有证据。无 P1；以下三项 P2 需修复。

## P2-1：编程式配置绕过校验，非法窗口可失去退出刷盘兜底

- 位置：`src/audit/log.ts:257`、`src/audit/log.ts:258`、`src/audit/log.ts:261`、`src/audit/log.ts:146`。
- 场景：`AuditLog.open(path, { syncWindowMs: NaN })` 成功；负数、Infinity、0.5 也均成功，`syncMaxEntries` 的覆盖值同样未经校验。NaN/负窗口既不走窗口=0 的逐条同步，也不注册 beforeExit，却会创建 unref 定时器；只有普通事件、事件循环自然结束时，无法兑现正常退出刷盘承诺。编程式配置是本包公开支持的入口，不能只验证 env。
- 实测：内联 Node 探针逐一传入 -1、NaN、Infinity、0.5，全部被接受。另外 env 窗口 `2147483648` 也被接受，append 时出现 `TimeoutOverflowWarning`，Node 将窗口实际改为 1ms，与配置值不符。
- 建议：先解析并统一校验最终配置，再取得锁和文件 fd；条数使用非负安全整数，窗口同时限制到计时器可表达范围（或明确实现长窗口）。补覆盖值和 env 上界负控。目前构造器解析 env 在 openSync 之后，解析抛错还会遗留已打开的日志 fd，前置校验可一并消除。

## P2-2：close / beforeExit 的独立 fsync 失败被静默吞掉

- 位置：`src/audit/log.ts:269`、`src/audit/log.ts:428`。
- 场景：fdatasync 成功、随后 fsync 抛 EIO。两处 catch 都不报告错误；beforeExit 路径甚至仍保留 healthy=true。close 路径无论成功失败都会置 healthy=false，该位无法向调用者区分正常关闭和同步失败。真实入口在 audit.close() 后可继续 process.exit(0)。
- 实测：注入正常 fdatasyncImpl 和抛出 `FSYNC_EIO` 的 fsyncImpl，append 普通事件再 close；close 成功返回，捕获到的 console.error 数为 0。现有失败测试同时令两种同步都失败，因此只验证了 fdatasync 的日志，掩盖此分支。
- 建议：保持清理必执行，在两个 fsync 异常分支显式置不健康并记录同步失败；如需停机方报告失败，应在释放资源后传播或返回失败状态。补仅 fsync 失败的 close 与 beforeExit 子进程测试。这里未声称 fdatasync 成功后必然丢数据，问题是新增同步步骤的失败不可观测，与本包“不静默”承诺不符。

## P2-3：新工作包覆盖已提交 W22 的供应链证据路径

- 位置：`docs/supply-chain/2026-11-13/run-metadata.json:6`；`docs/implementation/audit-group-commit.md:97`。
- 场景：W22 文档仍将该目录绑定到 `8ce8c9b2…`，但当前 metadata、SBOM 和 Trivy 已替换为 W23 的 `4af12cf5…`。在当前树中沿 W22 文档链接读取，会取得另一镜像的扫描记录；声明“覆盖取代”不能保留原绑定。也不符合任务要求的新目录归档。
- 核实：`git show HEAD:docs/supply-chain/2026-11-13/run-metadata.json` 仍能取回 W22 的完整 ImageID `sha256:8ce8c9b26c6d40e0294bbfd626fff650cba73e312baabc27e38b3bbd9d5ca820`，故历史对象尚未丢失，能够修复。
- 建议：保留原目录的 W22 记录，将 W23 全套扫描产物归档到独立运行目录，更新 W23 文档和 metadata 中 gateCommand 的路径；原记录可加明确的后继证据链接。

## 持久化与调用点核查

- 检查了 src 中直接 append 调用，以及 perimeter-extension 的 audit 回调、gateway 的 #tryAudit 包装和 push-approvals 回调。十类关键 kind 覆盖工具意图/执行前 policy.verdict、tool.call、普通审批与 W22 push 审批、prompt 提交、session 生命周期、repo.clone、git.push。未发现需要新增的关键 kind。
- harness-host 的审批决策回调仍先 append 再提交可用 allow；push-approvals 请求/决策回调也是 approval.request/approval.decision，命中关键集合。policy deny 同步后才发拒绝事件；终止清理仍沿原有 best-effort 收束语义执行，不应将文档的“审计失败→终止中止”理解为停止后续安全清理。
- 关键 append 在返回之前调用同 fd 的 fdatasync，包含先前所有积压；失败在 seq/head 赋值之前抛出。普通事件阈值和 timer 的 fdatasync 失败会粘滞置不健康并 console.error；下一次同步再次报告。checkWritable 强制同步，即使没有积压也执行探针。
- tool.result、usage、error 的普通分类符合接受的丢失窗口。SIEM 导出脚本读取已写入文件，没有新增“先落盘后外部动作”的调用门；启用批量模式时读者仍可能读到尚未同步的普通条目，不能把文件可读等同于持久化。
- timer unref、关键同步清 timer、close 移除监听器和 beforeExit 自然退出兜底均有有效测试。默认 env 缺省为 0，三个服务正常停机路径均显式关闭审计。窗口=0 的 append/checkWritable 保持原逐条 fdatasync；但 close 新增 fsync，失败新增 console.error，因此“生产路径零行为变化/逐字节复现”应收窄为写入持久化策略不变。

## 性能结论与证据边界（文档修订建议）

1. 六份归档 report 可复算表中吞吐。gc 四档分别为 13.6001、22.5750、27.8195、32.1422 prom/s；同日 N=128 的 +2.3% 和 N=32 的 -11.7% 算术正确。但每配置仅一个 run，没有重复或置信范围，不能将 +2.3% 列为已证实的因果收益，也不能排除未饱和档差异中的噪声。N=64/96 还缺同日 sync0 对照。建议改为“本次观察值”，将性能机制归因标为待验证。
2. `docs/implementation/audit-group-commit.md:76` 将 73–31ms 统称“不小于 50ms”存在算术错误；更关键的是并发 soak 的平均到达间隔不能代表实际逐条间隔。固定间隔 500 条微基准未归档，不能解释并发突发流。“批量 flush 更长”没有同步时长/次数原始证据。建议保留条件句：只有实际相邻普通事件间隔均大于窗口时才无法合批。
3. 文档已写“网关侧 88%+ 为关键事件”，但未附 kind 计数或计算来源。归档只含 append 总次数。N=128 覆盖窗网关 16650 条、modelgw 5697 条，网关占合计 74.5%；文本 mock 不触发工具，网关代码主要生成 prompt 和会话生命周期关键事件，modelgw usage 才是主要可合并流。应归档按 writer/kind 的计数，区分网关内比例和全流比例；关键路径保留逐条同步确实限制本方案收益，不能用它证明审计本身不是瓶颈。
4. `scripts/soak-perf.ts:299` 仅包装 append，timer flush 不计 busy，checkWritable 也不计。gc N=128 记录 busy=82.093s/178.577s=46.0%，其中 modelgw append 仅 0.343s，无法据此得出 modelgw 实际同步阻塞已接近零。文档正确披露了此缺口；真实 timer 耗时没有计数，无法补算其影响。ELU 含 timer 工作，但 ELU 下降不能独立证明吞吐提升原因。
5. W21 的“同步文件 I/O/事件循环为首个限制组件候选”应继续保持候选；profile 对最大可识别阻塞来源的证据仍成立。W23 没有移除关键同步工作，不能据微小收益证伪 W21，也不宜将“批量落盘能抬升满载吞吐”升级为确定结论。默认窗口=0 是保守且合理的选择；真实生产普通事件率还需按实际并发与响应时间测量，不能普遍断言低于门槛。
6. 崩溃窗口的严格上界需限定“同步成功且事件循环能够及时调度”：setTimeout 不是硬实时期限，I/O 失败后也无法继续保证 N ms 内落盘；阈值=0 表示禁用条数限制，不能代入 min 得到零。建议统一源码注释、实施记录和 progress 的表述。

## 验证结果与限制

- `GIT_TERMINAL_PROMPT=0 timeout 600 node --test --test-timeout=60000 tests/audit-group-commit.test.ts tests/audit.test.ts tests/audit-gate.test.ts`：48 pass / 0 fail，约 6.47s；其中新增 16 项全部通过。计数注入验证合批、同步调用时序、close/beforeExit 确实执行同步，优于只读 page cache 的断言。尚缺上述配置边界、单独 fsync 失败及 timer 失败分支的直接守卫。
- `GIT_TERMINAL_PROMPT=0 timeout 600 npm run typecheck`：exit 0。
- 首跑 test:bounded 的失败用例无法找回：实施记录明确未留存输出，检查本轮任务输出目录及临时日志未发现 W23 失败详情。因而无法指定失败用例单跑，也不能证明其与本包无关。两次复跑全绿仅按实施方记录采信；评审遵守不跑全量长测限制，未重跑 1280 项。请删除“判断为既有偶发”的确定归因，保留未知；后续全量验收必须留存失败名称与原始输出，再针对性单跑。
- 本机 `perimeter-control-plane:smoke`、run-metadata 和 Trivy Metadata.ImageID 三者均为 `sha256:4af12cf5be01baf838ca2cd1a0c6ab7249f0c951354fd100c5fbcd6c6f662905`。metadata.gateExit=0；用当前三份 Trivy 报告和 allowlist 只读重跑 gate，exit 0、失败 0、豁免命中 4。未重建镜像或重跑容器 smoke，SMOKE-PASS 仅按实施记录采信。
- 本轮测试产生的 42 个 audit/audit-gc 临时目录已按本轮创建时间精确清理；内联探针目录均 finally 删除。收尾未发现 mock-model、soak-gateway、gateway-process、gitproxy-child 或测试运行器残留，也未发现相关 PPID=1 进程。唯一 Node 名义监听 127.0.0.1:7265 属 11 月 12 日已启动的 Raycast Backend；已有外部评审监视器及其 sleep 未触碰。`web/escaped-test-link.txt` 不存在。未运行 soak，未新增 evidence 目录。
