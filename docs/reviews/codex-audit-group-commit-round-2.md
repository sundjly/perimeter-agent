VERDICT: approve

# W23 audit-group-commit 第二轮评审

基点：main @ b11e7c4，评审当前未提交工作树。第一轮三项 P2 已闭合；未发现新的阻断问题。仅新增本报告，未修改源码、测试或既有证据，未运行全量长测、soak、镜像构建或容器 smoke。

## 第一轮问题闭合

### P2-1：配置统一前置校验

- `resolveSyncOptions` 在 `AuditLog.open` 取得内核锁和 openSync 之前执行；env 缺省与编程式覆盖最终值共用 `assertSyncCount`。窗口限制为 0..2147483647 的安全整数，条数限制为非负安全整数。
- 独立内联探针逐一传入窗口和条数 -1、NaN、Infinity、0.5，全部拒绝；env 窗口 2147483648 也拒绝。失败后专用目录为空，没有日志或锁文件。结合源码执行顺序，非法配置路径不会取得日志 fd 或锁。
- 新增守卫覆盖上述非法值、窗口上界及条数 MAX_SAFE_INTEGER 正控、env 超上界负控。本轮通过；不为负面验证修改源码。

### P2-2：独立 fsync 失败可观测

- 独立探针令 fdatasync 成功、仅 fsync 抛 `FSYNC_EIO`：close 返回 `{ flushed: true, syncError: "FSYNC_EIO" }`，捕获 console.error 一次。直接 fstat 原 fd 得 EBADF，同路径能重新打开，证明 fd 已关闭且锁已释放。新增测试还验证 beforeExit 监听器移除。
- 自然退出子进程同样只注入 fsync 失败：exit 0，stderr 包含 beforeExit 的 FSYNC_EIO 上报，exit 处理器读取 healthy=false。新增 beforeExit 测试以同步计数确认 fdatasync 确实执行，避免只读 page cache 的假绿。
- 新增 timer 失败守卫确认定时器不抛未捕获异常、健康位粘滞置假并上报；close 双同步失败守卫确认 flushed=false 和 syncError。
- 网关、modelgw、gitproxy 的实际关闭入口仍忽略返回值，后两者可继续 process.exit(0)。但 close 内部已同步 console.error，上报不依赖调用方读取 syncError，满足本轮接受条件；这里不宣称同步失败会强制非零退出。

### P2-3：W22 / W23 证据隔离

- 对 HEAD 中 `docs/supply-chain/2026-11-13/` 全部文件核对：除 summary.md 外，9 份文件逐字节相等；summary 仅增加 W22 镜像绑定说明及 W23 后继链接。
- W23 独立目录为 `docs/supply-chain/2026-11-13-w23/`。本地 `perimeter-control-plane:smoke`、run-metadata 和 Trivy Metadata.ImageID 均为 `sha256:3a6c89522e8cb5926b2974be0fc81cc0adf406d75489208b00286970f19aa192`；sandbox 的 Trivy ID 与 metadata 一致，仍为 `sha256:3970b179ecba534c2773e1f49e3faac0abfef4f89badf524c90a5c7a262158f3`。
- metadata.gateExit=0，gateCommand 各目标及 summary 路径均指向 -w23。本轮省略 `--summary-out` 只读复跑当前三份报告与 allowlist：exit 0、PASS、失败 0、豁免命中 4。未重新扫描漏洞库；container-smoke SMOKE-PASS 按实施记录采信。

## 文档与计数核查

- 六项主要修订已落实：性能差值限定单次观察、无重复/置信区间；纠正平均间隔推导并保留条件句；以 writer/kind 计数替代无来源比例；保留 timer 计时缺口；W21 维持候选且收益机制待验证；窗口上界附同步成功/事件循环及时调度前提，阈值 0 明确表示禁用条数限制。
- 窗口=0 的承诺已收窄至 append/checkWritable 写入持久化策略不变，并披露 close 新增 fsync/失败上报/返回值。首轮全量失败归因保留未知；现存 `/tmp/w23r2-acceptance/bounded-r2.log` 尾部确为 1286 pass / 0 fail、natural_exit、exitCode 0。本轮未重跑全量。
- kind-counts 与辅助 run 报告绑定同一 runId `soak-20261113081713`，明确为 N=128/60s、窗口=0 的辅助采集，不与 3min 基准混用。gateway 各 kind 求和为 3152+768+512+256=4688，全为关键类别；modelgw 为 usage 1512；总数 6200，普通比例 1512/6200=24.3871%，四舍五入 24.4%，关键比例 75.6%。网关内 100% 与全流比例已正确区分，也明确不外推工具负载。
- 复核边界：原始 JSONL 已删除，当前归档能复算计数表、类别归属及百分比，并核对 run 身份；无法从逐条原始事件重新提取该分布。perf 覆盖窗计数与最终文件行数口径不同，不应直接视为矛盾。

## 非阻断文档建议

1. `src/audit/log.ts` 的配置/类注释仍有“真实生产…远低于攒批门槛”“真实生产到达率攒不出批”等确定表述，弱于主文档已经加上的“预计、须按部署测量”限定。建议同步收窄；production 默认 0 的选择不受影响。
2. 主实施记录 §4 的测量口径段落及其余摘要应统一明确 timedAuditLog 同时不计 timer flush **和 checkWritable**，目前主要重复披露前者；§8“≫20/窗”应改为“≫20 条/秒（50ms 窗）”。“同日对照消除环境日间波动”宜改“减少跨日差异”。这些文字不改变已经披露的单次测量证据边界。
3. writer/kind 归档若用于后续更强的实证结论，建议保留可脱敏复算的逐条 kind 序列或提取脚本及输入摘要。当前报告应继续按已归档聚合计数采信，不称逐条独立重放验证。

## 验证与收尾

- `GIT_TERMINAL_PROMPT=0 timeout 600` 下运行 Node 审计三文件，指定 `--test-timeout=60000`：54 pass / 0 fail，约 6.69s；覆盖新增六项守卫及原有 fail-closed 集成场景。
- `GIT_TERMINAL_PROMPT=0 timeout 600 npm run typecheck`：exit 0。
- 8 个既有测试文件的 diff 共 22 处，仅把返回 close 结果的表达式箭头改成块体丢弃返回值；close 调用次数、顺序与清理行为不变。类型检查通过，不需为这类机械适配另跑完整集成集。
- 本轮审计测试新增的 51 个 audit/audit-gc 临时目录已精确清理；独立探针目录均 finally 删除。结束时这些目录前缀无残留，相关测试运行器、mock-model、soak、gateway-process、gitproxy-child 均无残留，PPID=1 相关任务进程也无残留。
- Node 唯一监听仍为评审前已存在的 PID 64927、127.0.0.1:7265，未新增任务监听；`web/escaped-test-link.txt` 不存在。未新增 evidence 目录。
