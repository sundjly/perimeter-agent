# W21 r2 profile 摘要：网关栈子进程 CPU profile（N=64 饱和档 · 60s）

> r2 重采（评审 round-1 P2-3）：修复区间采集协议后重跑；本文件按祖先调用栈重新聚合，
> 文件 I/O 与网络写分开，SQLite 只陈述直接可辨识 JS 栈份额。聚合脚本为临时脚本（已删），
> 规则与全部中间数如下，可由本目录 `.cpuprofile` 独立复算。

## 采集命令

```bash
# 临时探针脚本（已删；内容为 runSoak 直调，证据=本目录 report.json/summary.md + 本文件）
node --experimental-strip-types /tmp/w21r2-prof-run.mjs
# 其中 hooks.wrapGatewayChildCommand 把网关栈子进程命令改写为：
node --cpu-prof --cpu-prof-dir=/tmp/w21r2-prof scripts/soak-gateway-child.ts '<cfg-json>'
```

runSoak 参数：`--sessions 64 --duration 60s --sample-interval 2000 --prompt-interval 2000 --split-process --perf`（其余默认 reconnectEvery=4/endEvery=8；基点 bf49106 工作区）。机器判定 PASS（60s 短跑资源斜率判据 skipped）。

## Run 事实（profiled run，r2 修复后采集器实测）

- prompt 完成 1327（≈22.0/s），ttft p95 856ms（同档不 profile 为 565ms——**profiler 开销使延迟不可与梯度直比**）；
- 网关子进程 ELU p50 0.73 / p95 1.00 / max 1.00；CPU 利用率（单核口径）max 0.50；
- 审计 busy 占覆盖墙钟 42.6%（子进程覆盖窗 0–58s，恰一次消费口径）；审计 append 3750 条 + modelgw 1267 条，逐窗 p99 的 p95 ≈8.8ms/条；
- 驱动 ELU max 0.07；mock 累计 CPU 0.3s/60s；load1 ≤4.1（12 核）。

## 聚合规则（唯一口径）

- **分母**：profile 含 33233 samples、节点 hitCount 合计 33064（差 169 ≈0.51%，为采样序列与节点命中计数的已知偏差，未逐样本对账；份额一律以 **hitCount** 为分母，"非空闲份额"分母 = hitCount 合计 − idle 15977 = 17087）。
- **自耗时** = 节点自身 hitCount（不含子调用）；**祖先调用栈** = 从该节点到 root 的调用链（CPU profile 树）。
- **文件 I/O 原生帧** = fdatasync/rename/open/writeFileUtf8/readdir/mkdir/readFileUtf8/existsSync/close/chmod/stat 及 write/writeBuffer 中**不经 Socket 调用链**的部分；**网络写** = 调用链含 `Socket`/`_writev`/`writevGeneric`/`node:net` 的 writev/write——writev 全部命中 Socket 网络写，**不计入文件 I/O**。
- **fdatasync/rename 等原生帧的组件归属** = 沿祖先栈找最近的 JS（file://）帧，按模块归类（src/audit → 网关审计；receipt-store/termination/idempotency/buildSession → 网关会话文件；pi-durable/dist/storage/sqlite → sqlite 存储）。
- **SQLite 份额** 只陈述 url 为 `pi-durable/dist/storage/sqlite/*` 的 JS 帧自耗时（直接可辨识部分）；**不外推**其触发的原生 fs 帧归属（本 profile 中不存在可辨识的此类调用栈）。

## Profile 概要（gateway-child-n64-60s.cpuprofile，33233 samples / 61.1s）

**TOP 自耗时（hit% = 占 hitCount 合计 33064）**：

| 份额 | 命中 | 函数 | 位置 |
|---|---|---|---|
| 48.3% | 15977 | (idle) | native（事件提供者等待） |
| **16.4%** | 5430 | **fdatasync** | native（同步落盘系统调用；**祖先栈全部为网关审计：append 5312、checkWritable 118**，见下） |
| 7.7% | 2561 | pi-durable sqlite storage JS 帧（合计） | node_modules/@earendil-works/pi-durable/dist/storage/sqlite/* |
| 7.1% | 2343 | node:internal 合计 | 含 child_process spawn 302（session.ts `runHostGit`/`#initOnHost`：每会话启动宿主 git 子进程） |
| 1.7% | 546 | (program) | native |
| **1.4%** | 473 | **rename** | native（祖先栈全部为网关会话文件路径，见下） |
| 1.3% | 417 | open | native |
| 1.1% | 397 | src/audit JS 帧（replay 254 等） | src/audit/log.ts |
| **1.1%** | 373 | **writev（全部 Socket 网络写）** | native |
| 0.6% | 187 | writeFileUtf8 | native |
| 0.5% | 169 | (garbage collector) | native |
| 0.4% | 143 | #committed | src/modelgw/budget-ledger.ts |

**fdatasync 组件归属（5430 hit，全部可追溯）**：网关审计 `src/audit/log.ts` 调用链 **5430（100%；append 5312、checkWritable 118）**——覆盖 auditCommand/submit/#route/#tryAudit/#start/#dispose 等全部调用点；**归属 sqlite = 0、归属预算账本 = 0**（即：本 profile 中不存在非审计路径的 fdatasync 调用栈）。

**rename 归属（473 hit，全部可追溯）**：幂等标记 `#checkPromptIdempotency@session.ts` 335 + receipt 落盘 `save@receipt-store.ts`（#stampReceipt/#acceptConnection）81 + 终止状态 `#writeTerminationState@server.ts` 37 + 会话文件 `#buildSession@server.ts` 20。**无任何 rename 节点可追溯到 sqlite checkpoint 调用栈**（r1 版摘要把 rename 归到 sqlite 的说法不成立，已撤回）。

**文件 I/O 与网络写分开**：文件 I/O 原生帧合计 **7368 hit = 22.28% hits = 43.12% 非空闲份额**（fdatasync 5430 + rename 473 + open 417 + writeFileUtf8 187 + readdir 137 + 文件 write/writeBuffer 247 + mkdir 101 + readFileUtf8 87 + existsSync 83 + close 76 + chmod 69 + stat 61）；**网络写仅 376 hit = 1.14%**（writev 373 全部为 `sendFrame@sender.js` 等 Socket 网络写路径 + write 3）——**r1 版把 writev 计入文件 I/O 的说法不成立，已撤回**。

**SQLite 只陈述直接可辨识 JS 栈份额**：pi-durable sqlite storage JS 自耗时 2561 hit = 7.7%（直接可辨识部分）；其写路径触发的原生帧在本 profile 中**不可辨识**（无 fdatasync/rename/writev 节点归属 sqlite 调用栈），按操作分解仍不可行（上游 `openNodeSqliteStorage` 无写耗时钩子，W19 已查明）。

**预算账本**：`#committed` JS 自耗时 143 hit = 0.4%（src/modelgw 模块合计 416 = 1.3%）——可见但小，不据此代表整条同步写路径贡献。

## 读法（与归因结论的连接）

- 非空闲样本中 **fdatasync 占 ≈31.8%**（5430/17087），全部来自网关审计（append 5312、checkWritable 118；每条 appendFileSync+fdatasyncSync）；**同步文件 I/O 系统调用合计 ≈43.1% 的非空闲份额**——事件循环时间耗在内核 I/O 等待上，而非 JS 计算（GC 仅 0.5%，CPU 利用率 max 0.50 = 半个核，单核口径）；
- 网络写（writev 1.1%）与会话文件 rename（1.4%）可见但远小于 fdatasync；sqlite JS 7.7% 为次要贡献者（无写耗时钩子，不按操作分解、不外推原生帧）。
