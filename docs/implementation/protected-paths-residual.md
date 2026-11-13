# W20：protected-paths 残余收口 —— 强制点在真实传输边界（gitproxy push 闸），r3 补洞、r4 收束资源失败路径、r5 闭合 round-4 P2×3、r6 换常驻组长持组 + 定时器钳制、r7 组长回报后零 fork（read 控制管道）

- 日期：2026-11-12（r2 同日修复轮 r3、r4、r5、r6、r7）；基点：main @ faee0ff + W20 r2 工作树；评审 `docs/reviews/codex-protected-paths-residual-round-1.md`（r1，changes_requested P1×5+P2×1）、`round-2.md`（r2，changes_requested P1×3+P2×3）、`round-3.md`（r4，changes_requested P1×2+P2×2）、`round-4.md`（r5，changes_requested P2×3）、`round-5.md`（r6，changes_requested P2×2）、`round-6.md`（r7，changes_requested P2×2，W20 最后修复轮）
- r1 结论「push 出口面已闭合」**不成立**：闸放在 bash 命令文本 + agent 可写的本地 git 状态上，别名/包装器/refspec/伪造 remote ref/merge/TOCTOU 均可绕过。r2 按规划方向把强制点移到**唯一受控内容出口的真实传输边界**：git 凭据代理（egress deny-all 下 push 必经）的 receive-pack 处理路径。r2 评审确认方向正确，再指出三类洞（历史绕过 / stdout 静默截断 / 资源边界不完整），r3 只补洞（见 §1）。r3 评审确认内容检测已闭合，指出资源失败路径不能可靠地只拒绝当前请求（EPIPE 崩进程 / 进程树未收束 / 取消未贯穿 / 预算不贯穿 advertisement / ulimit 单位错），r4 只修资源失败路径（见 §1 r4 节）。r4 评审确认常规失败路径复现全部通过、未再发现内容绕过与崩溃级问题，指出三个 P2 失败分支（直接进程先退出时组杀早退 / 无限总预算的 setTimeout 越界 / 测试 fixture 就绪失败泄漏），r5 只修这三个分支（见 §1 r5 节）。r5 评审独立复验 round-4 全部失败形态已闭合，但证伪 r5 的所有权声明（`kill(-pgid,0)` 探测成功无法区分同数值 PGID 的新旧组，存在复用窗口误杀面）并指出超大有限预算仍被 setTimeout 钳成 1ms，r6 以常驻组长取代探测、并补齐定时器钳制（见 §1 r6 节）。r6 评审独立复验 round-5 全部失败形态已闭合、未再发现内容绕过与崩溃级问题，指出两个 P2（正常结算仍会留下组长新启动的长睡进程——回报后 `sleep 86400` 与组杀存在 fork 竞态，macOS 实测 30 次快速调用泄 9 个孤儿；组长被外部单独击杀后超时/取消不再收束仍存活的 git/helper），r7 把组长常驻机制改为零 fork 的控制管道 `read`、并把外杀残余如实化（见 §1 r7 节，W20 最后修复轮）。

## 1. 修复轮摘要

### r2：强制点移到代理传输边界

r1 产出闸的失败面：①push 识别靠 bash 命令正则；②基线来自沙箱内 `refs/remotes`（agent 可写）；③只扫 HEAD（refspec/`--all`/显式 SHA 绕过）；④`git log` 默认输出不含 merge 差异；⑤扫描与审批快照漂移不失效。

r2 的强制语义：**对实际发送的字节做检测，且检测结果不可绕过**——

- push 的 receive-pack 请求必经代理。代理在 `#prepareReceivePack` 中把 body（命令区 + flush + PACK）**全量落盘**（既有 ByteBudget/全寿命 deadline 不变），然后**在发起上游 fetch 之前**跑 push 闸——拒绝时上游零写入。
- 基线只信上游：代理用自身凭据 GET 上游 `info/refs?service=git-upload-pack`（v1 advertisement）；ref 更新基线 = 上游该 ref OID；**沙箱内任何 git 状态不参与判定**。ref 创建（old=0）基线 = 上游默认分支（`symref=HEAD:refs/...`）；上游无默认分支 → 空树；空仓库的合法 unborn advertisement（全零 OID + `capabilities^{}`，r3 严格识别）→ 空树。ref 删除（new=0）不发送内容，跳过内容检测。
- 对象复核：pack（flush 之后的纯 PACK）在代理侧临时 bare 仓库 `git index-pack --stdin --fix-thin`（thin 缺对象由先取入的基线补齐，仍缺 → fail-closed）。
- 变更路径过与 policy **同一匹配器**（`pathGlobToRegex`）的通配符 deny 条目（`deriveProtectedTargets` 的 `UNCOVERED_WILDCARD` 分类，与挂载展开单一来源）；匹配前用 policy 同一 `normalizePath` 归一化（r3），审计保留原始路径。
- 解析失败 / 超限 / 上游不可达 / index-pack 或 diff 失败 → fail-closed 拒绝，固定类别：`advertisement-fetch-failed` / `advertisement-parse-failed` / `baseline-unknown` / `index-pack-failed` / `diff-failed` / `limit-exceeded` / `git-timeout` / `git-unavailable` / `internal-error`。
- 原 bash 层预扫描删除（`outgoing-gate.ts`、`output-gate.test.ts`；`perimeter-extension.ts` 接线回退）；policy `git push*` 四眼审批提示门保持（提示性质，内容强制只在代理）。

### r3：闭合 round-2 的 P1×3 + P2×3

1. **P1 历史绕过（最终树相同 ≠ 干净）**：不只比最终树。用 `git rev-list --parents <新tips> --not <上游 advertised tips>` 枚举**实际新增可达提交**（排除集只来自上游 advertisement，绝不读沙箱 git 状态），对每个新增提交相对每个父提交做树差异（根提交对空树；merge 对每个父），与每命令 (基线, 新 tip) 树差异**取并集**后匹配——中间提交新增后删除、修改后还原、merge 历史携带的保护内容全部命中。上游 tips 按基线（命令 refname + 默认分支）优先 fetch，其余 advertisement tips 补足到上限 `MAX_FETCHED_TIPS=64`；超出部分不 fetch——漏排除只会多扫提交（保守方向误报），不造成漏检。
2. **P1 stdout 静默截断**：`defaultRunGit` 的 stdout 越限**立即标记 overflow 并 SIGKILL 子进程**，结果带 `overflow` 旗标；扫描器任何 git 调用越限 → `limit-exceeded` 拒绝，绝不解析不完整输出（旧行为丢弃越限后的尾部——截断恰落在记录边界时尾部保护路径漏配）。
3. **P1 资源边界**：
   - 单请求总预算 `totalBudgetMs`（= 剩余 body 全寿命 deadline）传入 `scanReceivePack`，**贯穿全部 git 子进程**（每次调用 timeout = min(gitTimeout, 剩余)，到期 SIGKILL 收束；预算耗尽后的调用直接按超时失败）；
   - 删除 r2 重复的 index-pack 调用（r2 首次结果被丢弃——首次失败即拒）；
   - pack 头校验（魔数/PACK 版本 2-3/对象数 ≤`MAX_PACK_OBJECTS=200000`）在触上游前 fail-fast；`index-pack --max-input-size=<maxDecodedBytes>` 把调用方 body 预算同样约束到 index-pack 输入；count=0 的合法空 pack（指向已有上游对象的 ref 创建）放行，缺对象由 rev-parse fail-closed 兜住；
   - Linux 上对 index-pack 子进程设单请求资源上限（`/bin/sh -c 'ulimit -v 524288; ulimit -f …; exec "$@"'` 包装——args 经 `"$@"` 直传 execve 不经 shell 再解析；地址空间 512MiB + 文件大小 = pack 预算 + 16MiB 余量）；**非 Linux 平台跳过**（sh 无对应语义），如实入残余；
   - 扫描并发上限 `MAX_CONCURRENT_PUSH_SCANS=4`（超出立即拒绝当前请求，不排队）；
   - `pushGateTmpDir` 同时传给扫描器（r2 内层 bare 仓库仍落系统 tmpdir）；
   - **措辞更正**：HTTP body 的压缩字节上限只约束**传输字节**，不是解压炸弹防护——pack 内对象展开由上述对象数上限 / --max-input-size / Linux ulimit / git 实现共同约束，见 §2 第 7 条如实残余。
4. **P2 空仓库首推**：`parseAdvertisement` 严格识别合法 unborn 形态（**首条** `<全零 OID> capabilities^{}`；零 OID 配普通 refname 仍非法，unborn 行只能出现为首条）→ refs 空 + `unborn=true`，创建基线走空树。普通文件首推放行，首推 deploy.tf 在根提交对空树的差异处拒绝（真实链路双正负控覆盖）。
5. **P2 落盘生命周期清理**：mkdtemp 后**总 try/finally** 覆盖 open/写入/扫描/交接前异常——统一关句柄、取消来源、解除计时器、删临时目录；仅成功交接给转发阶段后清理责任转移给 dispose。注入测试覆盖第二次 open 失败与中途 write 失败（r2 实现的第二次 open 失败会泄漏句柄与整个目录）。
6. **P2 路径归一化**：匹配前复用 policy 同一 `normalizePath`（`x\Dockerfile.prod` → `x/Dockerfile.prod` 命中 `**/Dockerfile.*`），审计保留原始路径；真实链路回归覆盖。

### r4：闭合 round-3 的 P1×2 + P2×2（只修资源失败路径，KISS）

r3 评审确认内容检测闭合；四项指认的共同主题是「资源失败必须只拒绝当前请求、且按预算收束」：

1. **P1 EPIPE 致代理崩溃**：index-pack 对有界畸形 pack（合法头 count=1 + 零填充 4MiB）提前退出时，仍在 pipe 的输入向已关闭 stdin 写入 → 未捕获 `'error'` 直接终止整个代理进程（r3 实测 Node 退出码 1）。r4：stdin 侧统一经 `stream.pipeline` 收束——源文件错误 / `child.stdin` EPIPE / 正常完结都进回调，错误即杀组并按失败结果结算，绝不把 `'error'` 事件抛成未捕获异常。回归是**独立代理进程级**的（`tests/fixtures/gitproxy-child.mjs` 子进程跑同一 `GitCredentialProxy`）：断言响应 fail-closed 拒绝 + 代理进程仍存活（`exitCode===null`）+ 暂存目录清空 + 上游零写入——进程内断言 verdict 不足以捕获此类问题。
2. **P1 进程树收束 + 取消贯穿**：r3 超时只 `child.kill`，git 启动的 remote-http 等 helper 孙进程仍持有继承管道，执行器等 close 不能按预算返回；服务器客户端断开只 abort 外层 lifetime，扫描器接口无 signal。r4：git 子进程以 **detached 进程组**启动，超时/取消/越限/输入失败对**整组** SIGKILL；组杀后有界等待 exit 即结算（销毁我方 stdio 端——孙进程持有的管道不得拖住调用方）。`RunGitOpts.signal` / `ScanReceivePackOpts.signal` 把服务器的 `lifetimeAbort.signal`（客户端断开 / 全寿命到期）贯穿 advertisement fetch（`AbortSignal.any` 合流单次预算）与全部 git 子进程，触发即按超时同口径失败收束。三种真实链路有界验证：上游 HTTP 挂起（真实 helper 孙进程被整组收束、按预算返回、`ps` 无残留）、客户端上传完即断开（代理存活、名额/目录释放、无残留进程）、deadline 到期（总预算 < 单调用上限，绝对截止点驱动收束）——三例均同时检查子孙进程、扫描并发名额、目录全释放。
3. **P2 预算不贯穿 advertisement**：r3 的 remainingMs 在 fetch 返回响应头后即扣减，读 body / 后续操作不计入，Git 调用复用旧余额。r4：单请求预算改为单调钟（`performance.now`）**绝对截止点**——每个 body chunk 的读取都与剩余预算竞速，每次 git 调用前鲜算剩余，覆盖从 pack 检查、advertisement 完整读取到最终 verdict 全过程；慢 body 不再把旧余额带给后续调用。回归用原生 fetch + 真实 HTTP 慢 body（隔离 fake git，使新旧行为可确定性区分）：预算在 body 中途耗尽 → `git-timeout`（旧实现必然继续放行）；同服务器立即发完的广告正控不误伤。
4. **P2 ulimit -f 单位**：r3 按 KiB 折算 `ulimit -f`，但 Debian `/bin/sh`（dash）的 `-f` 单位是 **512 字节块**（POSIX）——实际文件上限只有声明的一半（r3 评审在最终镜像内 `/proc/self/limits` 实测证实）。r4：命名改为 `fileSizeBlocks512`，折算收敛到单一实现 `indexPackFileLimits()`（闸调用点与镜像内验证测试共用，防漂移）；ulimit 设置失败必须拒绝（`&&` 链接 `exec "$@"`，设置失败 sh 非零退出、git 不启动，不再用分号续接）。镜像内验证（最终控制面镜像、短容器、`--network none`、`--rm`）：读 `/proc/self/limits` 钉死 `Max address space=512MiB×1024`、`Max file size=blocks×512B`；小文件越限验证（限额内写入成功 / 4096B>1024B 被拒 / `ulimit` 非法参数时 git 不启动）。

附带清理：删除 r3 遗留的 `[DBG-fail]` console.error 调试语句（fail 简化为纯构造）。

### r5：闭合 round-4 的 P2×3（三个失败分支，小而确定）

r4 评审复现确认常规路径（畸形 pack、挂起 helper、客户端取消、有限总预算、ulimit 单位）全部通过；三个 P2 的共同主题是「失败分支也要收束」，r5 只修分支不改主语义：

1. **P2 直接 git 进程先退出时组杀早退**：评审复现——真实 fetch 的直接 git 进程被外杀后 helper（remote-http 等）持有继承管道，r4 的 `killGroup` 因 `exitCode/signalCode` 早退不发组信号，超时路径留下 3 个同组后代存活。r5 的修法：`killGroup` 对已退出的直接进程先 `kill(-pgid, 0)` 探测自有组，有残留即组杀；结算条件改为「直接子进程已退 **且** 组消失（周期重探）」+ `KILL_SETTLE_MS` 兜底；close 路径同样探测残留组。**（r5 当时声明「POSIX 保证组非空期间 PGID 不复用，探测即所有权校验」——r6 评审证伪：探测成功只证明「此刻存在一个同数值组」，无法区分新旧组；直接进程被回收到后续探测之间该数值可被同 UID 的其他进程组占用，存在误杀面。该探测逻辑与声明已由 r6 整体删除，见下节。）**回归保留：真实 fetch 中直接 git 被外杀、helper 链在 → 及时收束（r6 语义下以组长回报的真实退出状态结算）、`ps` 无残留组、扫描名额/临时目录同步释放。
2. **P2 无限总预算把 Infinity 传 setTimeout**：`totalBudgetMs` 是接口允许省略的；省略时逐 chunk race 把 `remainingMs()=Infinity` 传入 Node `setTimeout` 被錡成 1ms（`TimeoutOverflowWarning`）并把正常慢 body 误拒（评审实测 ~11ms 即拒，真实调用方在服务器路径显式传有限预算未受影响）。r5：总预算无限时不建逐 chunk race（单次 advertisement 10s 预算与有限总预算的竞速仍生效）。回归：省略 `totalBudgetMs` + 原生慢 body（80ms 后发完）+ 真实 pack 全链路（自包含 pack，unborn 广告，无基线 fetch）→ 放行且无 `TimeoutOverflowWarning`（进程内 `warning` 监听断言）。
3. **P2 测试 fixture 就绪失败泄漏**：`startChildProxy`（及 `startUpstream` 同类）原在 `await` 就绪之后才登记清理——就绪超时/提前退出路径留下存活子进程、端口与 `pg-child-*` 审计锁目录并拖住测试退出（评审实测 19s 后仍在）。r5：spawn 后、任何 `await` 前即登记幂等 `release`（SIGKILL + 等待退出 + 删目录）；就绪成功/失败均解除 timer 与监听；失败路径先有界终止并等待退出、删目录再 reject。回归：`--require` 预载吞掉 stdout 就绪行（进程存活、通告缺失）→ 有界拒绝，代理子进程/审计目录不残留（端口随进程退出释放）。
4. **r5 重构自测发现并闭合的回归（如实记录，非评审指认）**：r4 的 `killAndFinish` 在重赋 `settleTimer` 前先 `clearTimeout` 旧值，占位定时器 `setTimeout(() => {}, 2**30)`（refed，12.4 天）不会泄漏；r5 初版 `scheduleSettle` 重赋句柄前未清旧占位——组杀路径留下常驻 refed 定时器，测试/探针进程全部不退出（node:test 的 `keepAlive`+`subtestsPromise` 死锁形态）。r5 修复：去掉占位定时器（`settleTimer` 仅在 `scheduleSettle` 内创建，`finish` 守卫式清理）。裁剪对照实验钉死因果：仅去掉占位即自然退出；回归测试挂起会表现为外层 timeout 非自然退出，bounded runner 的 `settlement=natural_exit` 判据兜住此类回归。

### r6：常驻组长持有组身份 + 定时器钳制（闭合 round-5 的 P2×2）

r5 评审独立复验 round-4 全部失败形态已闭合、未再发现内容绕过与崩溃级问题；两个 P2 的共同主题是「机制依据与边界值」：

1. **P2 组身份由常驻组长持有（取代探测式所有权校验）**：r5 的 `kill(-pgid,0)` 探测无法证明「两次观察之间原组一直非空」，也无法区分同数值的新旧组——评审在内存包装层注入「旧数值已被另一组占用」验证了实现对复用状态无区分能力（未声称实测迫使内核复用 PID）。r6 把组身份改为**结构性持有**：`defaultRunGit` 在 POSIX 上 spawn detached `/bin/sh` **组长**，git 以组长的**子进程**（非 exec）运行，git 退出状态经独立 fd（第 4 段 stdio pipe，fd3）单行回报十进制状态（128+n = 信号死亡）；组长回报后关闭自身 stdout/stderr/fd3 写端并常驻（当时为 `sleep 86400` 循环，r7 已改为 fd4 控制管道上的内建 `read` 零 fork 常驻，见下节），直到父进程结算。组长未被回收 ⇒ 其 PGID 在整个可发信号窗口内**不可能被复用**，结算 = 始终对整组 SIGKILL → 等待组长 exit 被 Node 回收（KILL_SETTLE_MS=1s 仅为事件循环卡顿的有界兜底，不声称每次返回都已确认组长回收）→ 才解除组身份。探测逻辑（`groupAlive`/周期重探/close 探测）与「探测即所有权校验」声明全部删除；组长已死（罕见的外部击杀形态）→ 所有权已随回收解除，绝不再按旧 PGID 发组信号，只对直接句柄收尾。stdout/stderr 仍按原有界读取；ulimit 包装放在组长脚本内、git 之前（`&&` 链，设置失败 → 后台子链非零退出 → wait 回报非零 → git 不启动，语义不变）；`3<&-` 保证 fd3 写端只归组长；**`<&0` 显式 stdin 重定向为 POSIX 必需**——异步命令的 stdin 在显式重定向前被指到 /dev/null，不加则 `index-pack --stdin` 读不到父进程管道（开发中实测 13 项 e2e 全红后修复，见 §4）。正常结算条件 = git 退出状态（fd3）+ stdout EOF（组长回报后已关自身写端）齐备：stdout 完整、`code` = git 退出状态（与旧 close 口径一致）；状态与 EOF 分属两条管道、到达顺序无保证，任一到达都重查。**行为改进（如实）**：外杀 direct git 形态不再等超时——组长回报真实状态（SIGKILL → 137）后即结算（r5 的 close 结算要等 helper 持有的 stderr 管道，只能由超时收束），基线 fetch 按进程死亡诚实分类 `baseline-unknown`；组长被外部击杀的罕见形态（状态不可得 + 写端全关）→ 立即按失败结算，不等 timeout；写端仍被在途 git/helper 持有的形态 → 请求按超时/取消结算并释放名额，但后代遗留至自身超时/上游断开——r7 评审探针实测并如实列为残余（见 §2 第 7 条与 §1 r7 节）。win32 无组长（无 /bin/sh 与进程组语义）：直连 git、close 结算——部署/测试面均为 POSIX，边界如实。回归：真实 helper 收束（外杀 direct git）保留并升级断言（组长持组 pgid==组长 pid、按真实状态及时结算 <单调用预算、组零残留）；新增正常退出形态（运行中 `kill(-pgid,0)` 组可信号、结算后组长回收组消失零后代、无关进程组不受影响）；新增组长存活期间对其 PGID 的 SIGTERM 只作用于本组（本组及时失败结算、无关组存活）；超时形态在既有挂起测试中补运行中组长持组观察。
2. **P2 超大有限预算的 setTimeout 钳制**：r5 只排除了 Infinity；`totalBudgetMs=4294967296`（2^32）时逐 chunk race 把 ~4.29e9 的剩余预算直接传 `setTimeout`，被 Node 钳成 1ms 并发 `TimeoutOverflowWarning`——更宽松的总预算反而立即误拒 `git-timeout`（评审实测省略预算 ~161ms allow vs 传 2^32 约 4ms reject）。r6：新增 `TIMER_MAX_MS=2^31-1` 与 `clampTimerMs()`，**所有 setTimeout 时长过钳**（advertisement 逐 chunk race、git 子进程超时定时器、结算兑底定时器）；钳制后的 race 定时器只做预算记账，硬边界仍是 advertisement 单次 10s 的 fetch signal。回归：`totalBudgetMs=2^32` + 原生慢 body（80ms）+ 真实 pack 全链路（自包含 pack、unborn 广告）→ 放行且无 `TimeoutOverflowWarning`（进程内 `warning` 监听断言；与 r5 省略预算回归共用同一 fixture）。

### r7：组长回报后零 fork（read 控制管道） + 外杀残余如实化（收口 round-6 的 P2×2，W20 最后修复轮）

r6 评审独立复验 round-5 全部失败形态已闭合（超大预算正控、旧 PGID 注入复验、shell 审阅通过），未再发现内容绕过与崩溃级问题；两个 P2 都在 r6 新增的常驻组长本身：

1. **P2#2 正常路径泄漏（必修）：组长回报状态后不得 fork 任何外部进程**。r6 组长回报状态后以 `while :; do sleep 86400` 常驻——`sleep` 是外部命令，与父进程的组杀存在 fork 竞态：SIGKILL 发出后组长仍可能再 fork 一次，新成员不在组杀覆盖内（组长随后的退出不能带死它）。评审探针：30 次串行快速 `git --version` 全部成功，事后按精确 PGID 检查仍有 **9 个 PPID=1 的 `sleep 86400` 孤儿**；另在测试前后 ps 快照对比中新增 25 个同形态孤儿（r6 期间已累积 143 个存量，由协调者清理，归因不写入本文）。r7 修法（KISS）：常驻机制改为 shell 内建 `read _ <&4`——阻塞在**父进程持有写端的控制管道**（第 5 段 stdio pipe，fd4）上，组长在回报状态后不再 fork 任何外部进程，竞态从结构上消除；父进程结算顺序 = 整组 SIGKILL → 关闭控制管道写端兜底（组长 `read` 得 EOF 自行退出；组杀万一未覆盖组长时兜底）→ 等待组长 exit 被回收；`4<&-` 保证控制管道读端只归组长（git/helper 不持有）。次生收益（如实）：父进程自身崩溃/退出时写端关闭，组长 `read` 得 EOF 自行退出，不再有 86400s 的遗留窗。回归（`tests/fixtures/rungit-batch.cjs` spawn 内存包装 fixture，评审同款手法）：30 次串行快速 `git --version` 全部成功、每次调用的组长 pid 都被记录，批后按精确 PGID（detached 契约 pgid==组长 pid）检查零残留成员 + 孤儿长睡计数不增——不用 ps 轮询观察组长（实测串行快速调用下组长寿命 ~10ms，ps 快照系统性 0 命中，挂起形态才可见）。
2. **P2#1 组长被外部单独 SIGKILL 后的后代遗留：不加监督层，如实列为残余**。评审探针：真实 fetch 在途时仅外杀组长，执行器 ~1.1s 后按 `code=-1,timedOut=true` 返回并释放扫描名额，但 git/helper 三孙进程仍存活（git 已成 PPID=1 孤儿），直到自身超时/上游断开；最终 Linux 镜像内同形态复验成立。r7 不追加复杂监督层（对旧 PGID 的盲组杀有复用竞态——与 r5 评审证伪探测逻辑同一依据，r6 删除探测的理由原样适用；「组长死亡且 stdout 尚未 EOF 时成员必在」的观察存在，但据此对该数值组杀仍需写清复用竞态残余，零成本改进未做）。代码层删除的是**绝对表述**而非行为：`leaderGone` 分支保持「只对直接句柄收尾、立即结算、绝不再按旧 PGID 发组信号」。残余前提与边界（见 §2 第 7 条）：需要有人在 gitproxy 容器内单独外杀 /bin/sh 组长——租户沙箱在不同 Pod，无此能力；此时执行器拒绝请求并释放名额，后代可能遗留至自身超时/上游断开；部署侧由 Pod 重启/资源上限兜底。

负面验证（Break-r7-1）：组长脚本尾段改回 `while :; do sleep 86400; done` → r7 回归红，精确复现评审形态（4 个 PPID=1 孤儿 sleep，PGID 全部命中记录集；另一轮 2 个）→ 手工改回（`cmp` 与备份逐字节一致）→ 绿。

### KISS 取舍：命中即拒绝，不做代理侧审批绑定（W22 已闭合，见下节）

> 历史取舍（W20 交付时的状态，保留作为决策记录）：命中后直接拒绝，不实现「绑定精确
> (repo, ref, newOid 集合) 的已批准审批」的代理侧查询。当时判断：该绑定需要跨进程的
> 审批状态通道（代理 ↔ 网关 registry）+ (repo,ref,newOid) 三元组复核，且 bash 层审批
> 发生在 pack 存在之前——最小实现不引入这条通道。后果：含通配符保护路径的内容（含藏在
> 提交历史里的）无法经 agent push 离开沙箱，如属合法需求由部署方调整 deny_paths 或走
> 仓库外流程。

### W22：审批绑定（protected-push-approval，闭合上述取舍）

W22 以已识别的最小形状闭合本取舍（详见 [protected-push-approval](protected-push-approval.md)）：

- **命中仍 fail-closed**（上游零写入、扫描完整执行、资源上限/fail-closed 校验不跳过），
  但拒绝响应携带绑定精确推送内容的待审批记录：每条 ref 命令三元组 (refname, 上游当前
  OID, newOid)（含删除，按 refname 排序）+ repo + sessionId + policyHash + 命中路径集；
  403 响应体携带审批 ID 与指引（git CLI 不渲染 body 的残余不变，审计/操作面为权威）。
- **跨进程通道**：复用 registry 同款可信通道——gitproxy 以同一 internalToken POST 网关
  `/internal/git/push-approvals`（创建待审批）与 `/consume`（原子「已批 + 匹配 + 消费」）；
  审批状态唯一权威在网关侧 `src/gateway/push-approvals.ts`（内存，重启语义：待审批丢失
  需重推、已批丢失只会拒绝不能误放）；沙箱到网关无网络路径、审批 ID 非 bearer 凭据，
  放行只认服务端记录与内容匹配。
- **四眼复用 approvals.ts 语义**：自批双重比对 + 自动化身份禁批、approver 角色门（命令
  层同路径）、过期（默认 30min）、policy/ACL 变化失效、allow 先审计；前端/协议零改动
  （复用 approval.request/resolved 事件与 SessionView.approvals 视图，`tool: "git.push"`）。
- **重试放行**：三元组完全一致（基线移动/newOid 变/多推/少推 ref 全部失配拒绝）+ 命中
  路径 ⊆ 已批路径 + 未过期未失效 + **单次使用**（原子消费，重放拒绝）；通道未配置或
  不可达 → 维持硬拒。部署面默认开启（`PERIMETER_GITPROXY_APPROVALS_URL` +
  `PERIMETER_PUSH_APPROVALS_TTL_MS`，见 deploy/control-plane.yaml）。

### §6.3 硬链接：声明收窄（r2 起）

r1 的出口 nlink 探测只能发现「扫描时仍存在的多链接」，不证明「曾经写透」，且建立在不可信本地 git 状态上——随 bash 层预扫描一并删除。收窄后的如实声明：

- 代码层仅存信号：path-guard B1（write/edit/read 工具对 nlink>1 常规文件保守拒，write 时点）——**工具层写路径**的时点检测；
- **未覆盖**：bash 经 rw 路径的写透（含写后删链接）、launch 后新建的通配符挂载目标（本就没有 FS 面）、审批等待期与扫描期之间的变化；
- OS 级预防 = 部署侧要求（LSM，或保护挂载与一切可写路径不同 superblock——K8s initContainer + 独立 emptyDir 挂 RO 为可行形态），见 production-readiness 第 2 项解锁条件；
- 内核表述更正：`fs.protected_hardlinks` 的限定是限制对**非自有文件**建硬链接（除非链接者对其有读写权限），r1 曾误写「只约束 sticky world-writable 目录」（那是 protected_symlinks 的措辞），已删除。沙箱用户正是工作区文件属主，sysctl 不构成预防边界的结论不变。

## 2. 残余（如实，不夸大）

1. **~~合法推送保护路径内容被硬拒~~（W22 已闭合）**：审批绑定扩展已实现（见 §1 W22 节与 [protected-push-approval](protected-push-approval.md)）；残余收窄为：通道未配置/不可达时维持硬拒（fail-closed）、审批状态不持久（重启丢已批记录只会拒绝）、ACL 变更使在途审批失效需重推（有意语义）。
2. **git CLI 不渲染 403 响应体**：agent 只看到 `HTTP 403`/`the remote end hung up`，命中路径以审计与代理侧为准（审计 summary 列出命中原始路径）。
3. **保守方向误报/拒绝**：①分支创建基线 = 上游默认分支，陈旧 tip 的净树差异以删除形态出现；②历史排除集上限 `MAX_FETCHED_TIPS=64`，超出的上游 tips **不 fetch**——其对象也不在临时 bare 仓库中：推送历史若触及这些对象（如合并未取入分支的 tip），rev-list/diff-tree 缺对象 → fail-closed **拒绝**（r5 表述补齐：不只是「多扫提交」）；即便未触及，未排除 tip 的既有提交也可能被当作新增提交多扫（含其对父差异）→ 保守方向可能被拒；两者均为保守方向，正常开发流极少触发。
4. **历史枚举资源上限**：空仓库首推大历史（新增提交 >`MAX_DIFF_COMMITS=2000` 或总预算耗尽）→ fail-closed 拒绝；`MAX_DIFF_PATHS=50000` 同理。大历史首次迁移推送可能需要部署方调参（`pushGateGitTimeoutMs`）或分批推送。
5. **force push 的 thin 引用超出所取基线** → index-pack --fix-thin 失败 → fail-closed 拒绝（与上游 denyNonFastForwards + `git push*` 审批门共同收口，方向保守）。
6. **基线/排除对象按 refname 全量 fetch**（精确 SHA fetch 需上游开 `allowReachableSHA1InWant`，不假设）：大仓库成本受 `pushGateGitTimeoutMs`（默认 30s，硬上限 5min）与总预算约束，超时 → fail-closed。
7. **解压炸弹防护不完备（如实）**：传输侧上限（HTTP body 压缩/解压字节）不是解压炸弹防护；代理解析不受信 pack 的对象展开边界 = pack 头对象数上限（20 万）+ `index-pack --max-input-size` + Linux ulimit（内存 512MiB / 文件大小 pack 预算+16MiB，仅 Linux；r4 已修正 -f 的 512 字节块单位并在最终镜像内读 `/proc/self/limits` 实证数值，小文件越限行为实测）+ git 自身实现。**资源失败路径收束（r4 主体 + r5 补齐失败分支 + r6 换常驻组长 + r7 零 fork 常驻，均有真实链路回归）**：畸形 pack / 输入错误不再崩代理（进程级回归），超时/取消/输入失败对整组进程 SIGKILL；组身份由**常驻组长**结构性持有——detached /bin/sh 组长以子进程运行 git、退出状态经 fd3 回报、回报后常驻（r7 起：fd4 控制管道上的内建 `read`，组长回报后不 fork 任何外部进程，fork/组杀竞态消除；父进程崩溃时写端关闭、组长自行退出）直到父进程结算，组长未回收期间 PGID 不可能被复用，结算 = 始终整组 SIGKILL → 关控制管道写端兜底 → 等组长 exit 回收（含 1s 事件循环卡顿兜底）→ 才解除组身份（r5 的「直接子进程已退 + 组消失」探测式确认及其「探测即所有权校验、不误杀他组」声明已随 r6 评审证伪删除）；外杀 direct git 形态按组长回报的真实退出状态及时结算（不等超时，基线 fetch 诚实分类 baseline-unknown）；客户端断开/全寿命到期贯穿扫描器，单请求总预算为单调钟绝对截止点（advertisement 完整读取计入；预算省略时不建逐 chunk race，超 2^31-1 的有限值钳制后才进 setTimeout，r6）。**组长被外部单独击杀的残余（r7 如实化，评审探针实测）**：前提是需要有人在 gitproxy 容器内单独外杀 /bin/sh 组长（租户沙箱在不同 Pod，无此能力；部署面无此暴露面的正常边界内不触发）——此时执行器仍拒绝请求并释放扫描名额（绝不对旧 PGID 盲组杀，复用竞态与 r5 证伪理由相同），但在途 git/helper 可能遗留至自身超时/上游断开（评审探针：原生 HTTP 上游挂起 + 仅杀组长 → ~1.1s 结算，3孙进程git/helper 存活、git 成 PPID=1 孤儿；最终 Linux 镜像同形态复验）；部署侧由 Pod 重启/资源上限兜底。如实边界：ulimit 是**单进程**地址空间/单文件限额，不是请求累计内存/磁盘配额；ulimit 包装非 Linux 平台跳过（macOS 无此边界，部署面为 Linux）；`--max-input-size` 限制输入字节不等于限制对象展开总量；服务级兜底仍是 Pod 512Mi/1Gi emptyDir（服务失败/驱逐边界，不保证单请求失败保住代理）。跨请求 DoS 由扫描并发上限（4）+ 既有连接/预算边界收窄，不承诺消除。
8. **cmd.oldSha 未显式核对 advertisement OID**：陈旧 old 通常由上游 receive-pack 的 OID CAS 拒绝兜底；advertisement 与按 refname fetch 之间的漂移在旧对象缺失时由 rev-parse 拒绝（fail-closed），不额外做显式核对（减少证明依赖的改进项，未列为本轮范围）。
9. 模型通道（DLP audit-only）、任意网络出口（egress deny-all 部署面）、kubectl 流形真实集群验证（external_blocked）：维持既有边界声明。
10. **控制面镜像内 git 的 3 条无修复版 HIGH**（CVE-2026-105437/111760/114466，bookworm 2.39.5-0+deb12u3 尚无含修复版本；上游修复 2.54.1，沙箱镜像已钉 alpine git=2.54.1-r0 真修复）：闸的 git 子进程解析不受信 pack，CVE 面如实入 `deploy/vuln-allowlist.yaml`（expiry 2027-02-06）跟到期复核；升级路径 = Dockerfile 钉版行换含修复版本（优先评估隔离解析 worker 或固定校验的构建产物）。

## 3. 改动文件

| 文件 | 变更 |
|---|---|
| `src/gitproxy/push-gate.ts` | r2 新增（派生/解析/扫描/执行器）；r3：历史枚举（rev-list --parents + 每提交对每父树差异 + 空树根基线）、排除集来自 advertisement tips（上限 64）、stdout 越限即 overflow 旗标 + SIGKILL、totalBudgetMs 贯穿、pack 头校验 + `--max-input-size`、删除重复 index-pack、Linux ulimit 包装（非 Linux 跳过）、扫描并发上限、unborn advertisement 严格识别、normalizePath 归一化后匹配；r4：stdin 侧 pipeline 统一收束（EPIPE/源错误不再崩进程）、detached 进程组 + 整组 SIGKILL + 组杀后有界 exit 结算、`RunGitOpts.signal`/`ScanReceivePackOpts.signal` 取消贯穿（advertisement fetch 用 AbortSignal.any 合流）、单调钟绝对截止点（每 chunk 竞速 + 每调用前鲜算剩余）、ulimit -f 单位修正为 512 字节块（`indexPackFileLimits()` 单一实现）+ `&&` 链接 exec（设置失败拒绝）、删除 DBG 调试残留；r5：`killGroup` 对已退出的直接进程仍 `kill(-pgid,0)` 探测自有组并组杀（其「探测即所有权校验」声明经 r6 评审证伪并整体替换，见下）；总预算无限时不建逐 chunk race（Infinity 不进 setTimeout）；去掉 settleTimer 占位定时器并修复 scheduleSettle 重赋未清旧占位的泄漏（进程不退出）。r6：**常驻组长持有组身份**——detached /bin/sh 组长以子进程（非 exec）运行 git、退出状态经 fd3 单行回报、回报后关自身写端并 sleep 常驻直到父进程结算（组长未回收 ⇒ PGID 整个可信号窗口不可能复用；结算 = 始终整组 SIGKILL → 等组长 exit 回收（1s 卡顿兜底）→ 解除组身份；`groupAlive` 探测/周期重探/close 探测全删）；组长脚本内 `<&0` 显式 stdin 重定向（POSIX 异步命令 stdin 默认 /dev/null，不加则 index-pack --stdin 拿不到管道）与 `3<&-`（fd3 写端只归组长）；正常结算 = fd3 状态 + stdout EOF（任一到达都重查，两者顺序无保证）；win32 无组长直连 git（close 结算，边界如实）；新增 `clampTimerMs()`，所有 setTimeout 时长 min(值, 2^31-1)（超大有限预算不再被 Node 钳成 1ms + TimeoutOverflowWarning）。r7：**组长回报后零 fork**——常驻机制从 `while sleep 86400` 改为 shell 内建 `read _ <&4`，阻塞在父进程持有写端的控制管道（第 5 段 stdio pipe，fd4）上；父进程结算 = 整组 SIGKILL → 关控制管道写端兜底 → 等组长 exit 回收；`4<&-` 保证控制管道读端只归组长；旧形态的 fork/组杀竞态（评审实测 macOS 30 次快速调用泄 9 个 PPID=1 孤儿 sleep）从结构上消除；次生收益：父进程崩溃时写端关闭、组长自行退出（不再有 86400s 遗留窗）；组长被外部单独击杀的形态如实列为残余（不再声称代码层收束，见 §2 第 7 条） |
| `src/gitproxy/server.ts` | r2 落盘 + 转发前跑闸 + 配置项；r3：mkdtemp 后总 try/finally（open/写入/扫描/交接前异常统一收束：关句柄/取消来源/解除计时器/删目录，交接后转移给 dispose）、`pushGateTmpDir` 传扫描器、`totalBudgetMs`（剩余 body 全寿命）、`maxPackBytes`、测试注入 `pushGateOpenImpl`；r4：`lifetimeAbort.signal` 传入 scanReceivePack（客户端断开/全寿命到期 → 扫描器取消贯穿） |
| `src/gateway/outgoing-gate.ts`、`tests/output-gate.test.ts` | 删除（r2，bash 层产出闸整体撤除） |
| `src/runtime/perimeter-extension.ts`、`src/runtime/harness-host.ts`、`src/policy/engine.ts` | r2 预扫描接线/导出回退；perimeter-extension 注释改「强制点在代理」 |
| `src/gateway/protected-mounts.ts` | `UNCOVERED_WILDCARD` 注释改指 push-gate（同一分类，单一来源不变） |
| `deploy/control-plane.Dockerfile` | `git=1:2.39.5-0+deb12u3` 钉版安装（闸需要 git 子进程） |
| `deploy/control-plane.yaml` | gitproxy 挂 policy ConfigMap + `PERIMETER_GITPROXY_POLICY_FILE`；`/tmp` emptyDir 1Gi（磁盘承载落盘与 git 对象；受 receiveLimits 与磁盘双重约束——不声称解压炸弹防护） |
| `scripts/container-smoke.sh` | gitproxy 正控补 policy env（镜像内 COPY 的同一份 policy） |
| `scripts/demo.ts`、`tests/demo-e2e.test.ts` | demo/dev 拓扑同源接线 protectedGlobs（demo 推送内容不命中，零闸噪音） |
| `tests/gitproxy-push-gate.test.ts` | r2 16 项；r3 新增 11 项：历史绕过三形态（新增后删除 / 修改后还原 / merge 携带分支历史）、stdout 越限（约 1.7 万普通文件 + 尾部 zzz.tf → limit-exceeded）、空仓库首推双态（普通放行 / deploy.tf 拒）、反斜杠路径归一化、`pushGateTmpDir` 传入扫描器 + 零残留、并发上限、总预算（已尽不触上游 / 中途耗尽收束）、pack 头非法/超限不触上游、`--max-input-size` 传递 + 注入 happy-path 互证、落盘失败注入（第二次 open / 中途 write → 503 固定类别 + 目录零残留）；pg-proxy-* 审计目录清理补齐（r2 遗漏）；r4 新增 5 项：**独立代理进程级**畸形 pack 回归（合法头 count=1 + 零填充 4MiB → 403 fail-closed + 代理进程仍存活 + 暂存目录清空 + 上游零写入；`tests/fixtures/gitproxy-child.mjs` 子进程 fixture）、上游 HTTP 挂起（真实 remote-http helper 整组收束 + 按预算返回 + ps 无残留 + 名额/目录释放）、总预算 deadline 到期（同上检查）、客户端上传完即断开（取消贯穿 → 代理存活 + 名额/目录/进程全释放）、慢 advertisement body 预算回归（原生 fetch + 真实慢 HTTP + 快 fake git 隔离，旧实现必绿新实现必拒）+ 健康广告正控；`--max-input-size` 用例扩 ulimit 512 字节块单位断言；r5 新增 3 项：直接进程先退出（真实 fetch 外杀直接 git、helper 持有管道 → 超时路径仍组杀收束，按期返回 + ps 组收束精确断言 + 名额/目录释放）、省略 totalBudgetMs（原生慢 body + 真实 pack-objects 全链路放行 + 进程内 warning 监听断言无 TimeoutOverflowWarning）、fixture 纪律（`--require` 吞就绪行 → 有界拒绝 + 代理子进程/端口/审计目录不泄漏）。r6 新增 3 项 + 1 项升级 + fixture 抽取：常驻组长正常退出形态（运行中组长持组 pgid==组长 pid、`kill(-pgid,0)` 组可信号、结算后组长回收组消失零后代、无关进程组不受影响）、组长存活期间对其 PGID 的 SIGTERM 只作用于本组（本组及时失败结算 code=-1 非 timeout、无关组存活）、超大有限预算 totalBudgetMs=2^32（原生慢 body + 真实 pack 全链路放行 + 无 TimeoutOverflowWarning，>2^31-1 钳制后才进 setTimeout）；r5 外杀回归升级为 r6 语义（组长持组断言 + 按组长回报的真实退出状态及时结算 <单调用预算 + 组零残留精确断言），r4 挂起测试补运行中组长持组观察；慢 body/真实 pack fixture 抽取为 `makeRealPack()`/`startSlowUnbornAd()`/`startSlowNormalUpstream()`/`observeLeader()` 共用。r7 新增 1 项：批量（30 次）串行快速 `git --version` 后按精确 PGID 零残留成员 + 孤儿长睡计数不增（spawn 内存包装 fixture `tests/fixtures/rungit-batch.cjs` 记录每次调用的组长 pid——不用 ps 轮询：实测快速调用下组长寿命 ~10ms，ps 快照系统性 0 命中、挂起形态才可见；detached 契约 pgid==组长 pid，记录集即精确 PGID 集合） |
| `tests/protected-paths-docker.test.ts` | r4 新增 2 项（需 docker 与最终控制面镜像，短容器 / `--network none` / `--rm`）：`/proc/self/limits` 读回钉死 ulimit -v/-f 数值（经 `indexPackFileLimits()` 同源折算，r3 曾按 KiB 误解 -f）；限额内写入成功 / 超限写入被拒 / ulimit 设置失败时 git 不启动（`&&` 链拒绝语义） |
| `tests/gitproxy.test.ts` | push 留痕用例改纯删除 ref（闸短路，语义不变） |
| `tests/fixtures/gitproxy-child.mjs` | r4 新增：独立代理子进程 fixture（同一 `GitCredentialProxy` 跑在另一个 Node 进程，stdout 打 `{port}` 行；进程级回归用——内嵌实例无法区分「代理崩溃」与「单请求 fail-closed」）；r5：配套测试侧 fixture 纪律改造（见上） |
| `tests/fixtures/rungit-batch.cjs` | r7 新增：spawn 内存包装 + 批量执行器（CJS——补丁须先于 push-gate 模块图的 builtin ESM facade 创建；对 `/bin/sh` + 组长脚本片段的 spawn 记录 pid，批次结束输出 JSON；stdout 单行 JSON 供测试断言） |
| `tests/protected-paths.test.ts`、`tests/protected-paths-docker.test.ts` | 移除 r1 产出闸用例（覆盖由 push-gate 测试承接） |
| `tests/deploy-manifests.test.ts` | production gitproxy entrypoint env 补 POLICY_FILE；policy 挂载/环境/tmp 卷断言；W22：push 审批通道两端 env 断言（见 protected-push-approval.md §3） |

W22 改动文件清单见 [protected-push-approval.md §3](protected-push-approval.md#3-改动文件)（push-gate 三元组、push-approval 通道客户端、gitproxy server 审批分支、gateway push-approvals registry + 端点 + Session 接线、deploy env、新增测试 16 项 + deploy-manifests 断言）。

测试基建教训（如实）：内嵌代理的测试进程里，对同一进程的 HTTP 服务发起**同步** exec 会自死锁——git 助手一律异步 spawn；指向已有上游提交的 ref 创建，git 发送**合法空 pack（对象数 0）**——pack 头校验只设上限不设下限，缺对象由 rev-parse fail-closed 兜住。

## 4. 负面验证（手工改坏实际代码路径 → 红 → 手工恢复；未用 git 回退）

r3 三组（改坏后单跑对应用例确认红，手工恢复后 `cmp` 与备份逐字节一致）：

1. **Break-1（历史枚举）**：新增提交的父差异集合置空（退回 r2 只比最终树）→ 「中间提交新增后删除」「修改后还原 + merge 历史」两条用例红（放行）→ 恢复后绿。
2. **Break-2（stdout 越限）**：diff 越限旗标改为忽略 → 「海量普通文件 + 尾部保护路径」用例红（放行，复现 r2 静默截断）→ 恢复后绿。
3. **Break-3（落盘清理）**：总 finally 的 `!handedOff` 清理分支置空 → 「pushGateTmpDir 零残留」用例红（目录残留）→ 恢复后绿。

r4 四组（同法，全部单跑红后手工恢复、恢复后全绿）：

1. **Break-r4-1（EPIPE 收束）**：stdin 侧 pipeline 换回裸 `s.pipe(child.stdin)`（不监听 stdin error）→ 进程级回归红（`fetch failed: other side closed`——代理进程被未捕获 EPIPE 终止，无响应）→ 恢复后绿。
2. **Break-r4-2（组杀 + 取消贯穿）**：组杀退化为只 `child.kill`（不杀进程组）+ gitCall/advertisement fetch 移除 signal → 「客户端上传完即断开」红（暂存目录残留——取消未贯穿扫描器）→ 恢复；再单独只退化组杀 → 「上游挂起」红（ps 断言捕获 remote-http helper 残留）→ 恢复后绿。
3. **Break-r4-3（ulimit 单位）**：`ULIMIT_F_BLOCK_BYTES` 改回 1024（复现 r3 的 KiB 误解）→ 镜像内 `/proc/self/limits` 用例红（Max file size 只有声明值一半）→ 恢复后绿。
4. **Break-r4-4（慢 body 预算）**：advertisement 读 body 还原 r3 旧行为（无预算检查、无竞速，读失败走外层 catch）→ 慢 body 回归红（类别 `advertisement-fetch-failed` ≠ 预期 `git-timeout`——读 body 不计预算，靠既有单次 timeout 兑住且语义漂移）→ 恢复后绿。

r5 四组（同法：改坏实际代码路径 → 单跑红 → 手工改回，`cmp` 与备份逐字节一致）：

1. **Break-r5-1（直接进程先退出分支）**：`killGroup` 的 exited 分支改回早退 → 「直接进程先退出」用例红（ps 捕获 helper 残留）→ 改回后绿。
2. **Break-r5-2（无限预算 race）**：readChunk 的无限截止短路改回无条件建 race → 「省略 totalBudgetMs」用例红（复现评审形态：`TimeoutOverflowWarning` + ~1ms 误拒 git-timeout）→ 改回后绿。
3. **Break-r5-3（fixture 失败路径）**：waitReadyPort 超时回调跳过 release → 「fixture 纪律」用例红（就绪失败的代理子进程残留断言）→ 改回后绿且无残留进程。
4. **Break-r5-4（占位定时器回归）**：恢复 `settleTimer` 占位定时器 + 非守卫 clearTimeout（复现 scheduleSettle 重赋未清旧占位的泄漏形态）→ 纯执行器探针挂起（心跳被迫 `exit(9)`，非自然退出）→ 改回后探针自然退出 + 全套件 35/35 自然退出。

r6 三组（同法：改坏实际代码路径 → 单跑红 → 手工改回，`cmp` 与备份逐字节一致）：

1. **Break-r6-1（整组 SIGKILL 依据）**：`killGroup` 的组长存活分支退化为只杀直接句柄（不组杀）→ 「r4 P1 上游挂起」用例红（`ps` 捕获 helper 残留——「挂起上游的 git/remote-http 进程必须已整组收束」断言）→ 手工改回后绿。另有一次改坏尝试（组长脚本去掉尾部 `sleep` 循环）在挂起形态不红（组长尚存活于 `wait`，组杀仍成立），据此换用更强的判别点——如实记录，不夸大该尝试的判别力。
2. **Break-r6-2（定时器钳制）**：advertisement 逐 chunk race 的 `clampTimerMs` 移除（剩余预算直传 setTimeout）→ 「超大有限预算」用例红，精确复现评审形态：两条 `TimeoutOverflowWarning: 4294967286 does not fit into a 32-bit signed integer` + ~1ms 误拒 `git-timeout` → 手工改回后绿。
3. **Break-r6-0（开发中实测发现，非评审指认）**：组长脚本初版未给 git 显式 `<&0` stdin 重定向——POSIX 规定异步命令的 stdin 在显式重定向前被指到 /dev/null，`index-pack --stdin` 读不到父进程管道 → 13 项 e2e 全红（`index-pack-failed`）→ 补 `<&0` 后全绿。该形态已钉入组长脚本注释与 §1 r6 描述。

r2 两组保留：命中分支改永不拒 → e2e 拒绝用例红；advertisement fetch 失败改放行 → scanReceivePack 单测红。

r7 一组（同法：改坏实际代码路径 → 单跑红 → 手工改回，`cmp` 与备份逐字节一致）：

1. **Break-r7-1（零 fork 常驻）**：组长脚本尾段改回 `while :; do sleep 86400; done` → r7 回归红，精确复现评审形态：批后按精确 PGID 捕获 PPID=1 孤儿 `sleep 86400`（一轮 4 个、另一轮 2 个——fork/组杀竞态为概率性，泄漏数浮动如实记录）→ 手工改回后绿；被拒杀进程已逐一清理，无存量。

W22 三组（同法：改坏实际代码路径 → 单跑红 → 手工改回，`cmp` 与备份逐字节一致，详见 [protected-push-approval.md §5](protected-push-approval.md#5-负面验证手工改坏实际代码路径--红--手工恢复未用-git-回退恢复后-cmp-与备份逐字节一致)）：

1. **Break-1（消费匹配）**：`PushApprovals.consume` 三元组比对置空 → 失配矩阵 unit 与「newOid 变」e2e 红 → 恢复绿。
2. **Break-2（单次消费）**：consume 不标记 consumed → 「重放拒绝」红 → 恢复绿。
3. **Break-3（通道结果置之不理）**：gitproxy 命中分支无条件放行 → 「通道不可用维持硬拒」红 → 恢复绿。

W22-r2 两组（同法，闭合 codex round-1 P2 的修复验证）：

1. **Break-A（过期回收）**：`PushApprovals.create` 的 `#sweepExpired()` 调用注释 → unit「去重（r2）」「TTL 后容量恢复（r2）」红（过期 pending 永久占容量且被去重误命中）→ 手工恢复（cmp 一致）→ 绿。
2. **Break-B（去重）**：去重循环首行插入 `continue` → unit「去重（r2）」红（重复重试无限增长）→ 手工恢复（cmp 一致）→ 绿。

## 5. 验收（新鲜实测，r5 后全量重跑）

| 项 | 结果（r6 后新鲜实测） |
|---|---|
| `npm run typecheck` | exit 0 |
| 改动测试单跑（timeout 300 + `--test-timeout=60000`） | gitproxy-push-gate 38/38（35 + r6 新增 3：组长正常退出形态 / 组长存活期间 PGID 信号只作用于本组 / 超大有限预算 2^32 慢 body 正控；外杀回归升级、r4 挂起测试补组长观察）、gitproxy + deploy-manifests + demo-e2e 72/72、protected-paths-docker 镜像内 ulimit 2/2（在 r6 最终镜像上复跑）—— 0 fail，全部自然退出 |
| `npm run test:bounded` | 见 §5.1 |
| 资源 | 无遗留测试进程（`ps` 无 PPID=1 的 mock-model/server/gitproxy-child/git 残留）、无测试容器、`$TMPDIR` 与 /tmp 无本轮 `pg-*`/`pushgate-*` 目录（/tmp 存量 `pg-V*.ts`、`pushgate-r4.ts` 为 2026-11-12 17:34–17:42 本轮开始前的探针文件，非目录非进程，按纪律不动、如实记录）；无测试监听残留（端口 7265 为用户存量 Raycast 应用，17:53 启动早于本轮）；`web/escaped-test-link.txt` 不存在 |
| 控制面镜像重建 + 冒烟 | 见 §5.1（src/ 变更后一次性重建） |
| 供应链门禁 | 见 §5.1 |
| k8s 集群演练 | 未跑：本轮不涉及 kubectl 后端链路；清单无新变更（r2 已含 policy 挂载/tmp 卷/env，由 deploy-manifests 断言与镜像冒烟覆盖），集群侧留待下次演练（如实记录） |

### §5.1 验收补记（r6 实测后回填）

- `npm run test:bounded`：1225 tests / 1225 pass / 0 fail / 0 skipped / 0 cancelled，settlement=natural_exit，exit 0（wall ≈133s；r5 基线 1222 → 净 +3：r6 三项新回归）。
- 控制面镜像一次性重建（r6 全部源码改动后）：ImageID `sha256:635799d1fd5334f5e0282c3cf6f56379e60fa6dee95f7da508363057c3f33e37` → `scripts/container-smoke.sh perimeter-control-plane:smoke` **SMOKE-PASS** exit 0；镜像内 ulimit 限额验证在该最终镜像上复跑 2/2 通过。
- 沙箱镜像：未改（无沙箱侧代码/依赖变更），维持 `sha256:3970b179ecba534c2773e1f49e3faac0abfef4f89badf524c90a5c7a262158f3`（git 2.54.1-r0）。
- 供应链门禁：`scripts/image-supply-chain.sh` **PASS（失败数 0，豁免命中 4**：kubectl×3 + zlib will_not_fix，同批 expiry 2027-02-06**）**；产物 `docs/supply-chain/2026-11-12/`（同日覆盖更新），run-metadata `imageIdentities` 绑定上述两个最终 ImageID（control-plane=`635799d1…`、sandbox=`3970b179…`）。
- 当日协调者清理的 41 个孤儿 mock 与 1 个 server 进程：缺少原 PID/PPID/PGID、启动命令与对应测试退出记录，无法从批次时间戳可靠区分具体 fixture 失败与外层测试被中断，**归因保持未定**（不得写成 OrbStack 掉线或运行时事故已定论）；同期已独立证明并修复本包新增 fixture 的就绪失败泄漏路径（r5 P2#3），并复验 bounded 全量 natural_exit。

环境记录：r5 修复「占位定时器泄漏」前的多轮探针/测试运行曾以非自然方式挂起（bash timeout 强杀），期间产生的 `$TMPDIR` 脚手架残留已随 r5 清理；r6 全量运行 natural_exit，无运行时事件。本轮 `/tmp` 存量探针文件（`pg-V*.ts`、`pushgate-r4.ts`，17:34–17:42，早于 r6 会话）按纪律未动，如实记录。

### §5.2 验收补记（r7 实测后回填）

- `npm run typecheck`：exit 0。
- 改动测试单跑（timeout 300 + `--test-timeout=60000`，r7 后新鲜实测）：gitproxy-push-gate **39/39**（38 + r7 新增 1：批量 30 次串行快速 `git --version` 后按精确 PGID 零残留成员）、gitproxy + deploy-manifests + demo-e2e **72/72**、protected-paths-docker 镜像内 ulimit **2/2**（在 r7 最终镜像上复跑）——0 fail，全部自然退出。
- `npm run test:bounded`：**1226 tests / 1226 pass / 0 fail / 0 skipped / 0 cancelled**，settlement=natural_exit，exit 0（wall ≈133s；r6 基线 1225 → 净 +1：r7 一项新回归）。
- 资源：`ps` 无新增 PPID=1 的 sleep/git/mock-model/server/gitproxy-child（仅系统守护进程命中名称关键字，逐一核对为 macOS 系统组件）；`/tmp` 无本轮 `pg-*`/`pushgate-*` 目录（存量探针文件 `pg-V*.ts`、`pushgate-r4.ts` 早于本轮会话，按纪律不动、如实记录）；`web/escaped-test-link.txt` 不存在；测试监听残留仅端口 7265 为用户存量 Raycast 应用（早于本轮）。负面验证红轮产生的孤儿 sleep 已逐一清理，无存量。
- 控制面镜像一次性重建（r7 源码改动后）：ImageID `sha256:f6e8a1ef20107c21b9fdd12d35e782c8028391cf9ee297d531120f7f1dcf2cd9` → `scripts/container-smoke.sh perimeter-control-plane:smoke` **SMOKE-PASS** exit 0；镜像内 ulimit 限额验证在该最终镜像上复跑 2/2 通过。
- 沙箱镜像：未改（无沙箱侧代码/依赖变更），维持 `sha256:3970b179ecba534c2773e1f49e3faac0abfef4f89badf524c90a5c7a262158f3`。
- 供应链门禁：`scripts/image-supply-chain.sh` **PASS（失败数 0，豁免命中 4**：kubectl×3 + zlib will_not_fix，同批 expiry 2027-02-06**）**；产物 `docs/supply-chain/2026-11-12/` 同日覆盖，run-metadata `imageIdentities` 绑定最终 ImageID（control-plane=`f6e8a1ef…`、sandbox=`3970b179…` 未变）。
- k8s 集群演练：未跑（不涉及 kubectl 后端链路，清单无新变更），如实记录。
- 开发过程如实记录：r7 初版回归用「ps 轮询观察批量期间组长」的方案不可行——串行快速调用下组长寿命 ~10ms，macOS ps 快照系统性 0 命中（挂起形态才可见，实测确认），改用评审同款 spawn 内存包装 fixture（确定性记录 pid）后闭合。

## 6. 对既有文档残条目的状态同步

- `s2-protected-paths-gaps.md` §6 第 2 条：push 出口强制点 = 代理传输边界（r1 的 bash 层产出闸撤销，r1 结论更正；r3 补历史枚举/越限 fail-closed/资源边界后，「保护内容（含历史藏匿）无法经 push 出站」在闸配置生效前提下成立；r5 补齐直接进程先退出的组收束与无限预算分支；r6 换常驻组长持组 + 超大有限预算钳制；r7 组长回报后零 fork + 外杀残余如实化）；第 3 条：出口 nlink 探测撤除、声明收窄为 path-guard B1 时点信号 + 部署侧预防，protected_hardlinks 错误限定语删除。
- `production-readiness.md` 第 2 项、`handoff.md` §5 对应行、progress S2：同步更新（证据指向本文与 [protected-push-approval](protected-push-approval.md)；控制面最终身份 = W22-r2 ImageID `8ce8c9b2…`）。
- `docs/supply-chain/2026-11-11/`：历史归档保留，summary.md 顶部注明被 2026-11-12（r2/r3 最终 ImageID）取代——旧目录的扫描/冒烟证据只对旧镜像有效，不得混用于新镜像结论；`docs/supply-chain/2026-11-12/` 被同日覆盖绑定 r7 ImageID，2026-11-13 起顶部注明被 `2026-11-13/` 取代（W22 初轮 `ac8a9beafa1b…`，r2 同日覆盖绑定最终 ImageID `8ce8c9b2…`）。

### §5.3 验收补记（W22 实测后回填）

- `npm run typecheck`：exit 0。
- 改动测试单跑（timeout 300 + `--test-timeout=60000`，W22 后新鲜实测）：gitproxy-push-approval **16/16**（新增文件）、gitproxy-push-gate + gitproxy + receive-pack + deploy-manifests **122/122**（deploy-manifests 含 W22 新增 env 断言，单独复跑 38/38）、demo-e2e + wiring + four-eyes **35/35**、protected-paths-docker **23/23**（含最终镜像内 ulimit 限额 2/2 复跑）—— 0 fail，全部自然退出。
- `npm run test:bounded`：**1259 tests / 1259 pass / 0 fail / 0 skipped / 0 cancelled**，settlement=natural_exit，exit 0（wall ≈133s；其中 gitproxy-push-approval 16 项与 deploy-manifests W22 断言 1 项为本包新增）。
- 负面验证 3 组（W22，见 §4 末尾与 protected-push-approval.md §5）：消费匹配置空 / 单次消费置空 / 通道结果置之不理，均红后手工恢复（cmp 逐字节一致）后绿。
- 控制面镜像一次性重建（W22 全部源码改动后）：ImageID `sha256:ac8a9beafa1b30064ad92dadc6d909ca347e2737ffac10e90e715d7c3d23b8e1` → `scripts/container-smoke.sh perimeter-control-plane:smoke` **SMOKE-PASS** exit 0；镜像内 ulimit 限额验证在该最终镜像上复跑通过。
- 沙箱镜像：未改（无沙箱侧代码/依赖变更），维持 `sha256:3970b179ecba534c2773e1f49e3faac0abfef4f89badf524c90a5c7a262158f3`。
- 供应链门禁：`scripts/image-supply-chain.sh` **PASS（失败数 0，豁免命中 4**：kubectl×3 + zlib will_not_fix，同批 expiry 2027-02-06**）**；产物 `docs/supply-chain/2026-11-13/`（新日期目录），run-metadata `imageIdentities` 绑定最终 ImageID（control-plane=`ac8a9beafa1b…`、sandbox=`3970b179…` 未变）；`docs/supply-chain/2026-11-12/` 顶部已注明被本目录取代。
- k8s 集群演练：未跑（清单仅增 env，由 deploy-manifests 断言与镜像冒烟覆盖；不涉及 kubectl 后端链路），如实记录。
- 资源：`ps` 无新增 PPID=1 的 mock-model/server/gitproxy-child/git/sleep 残留；`/tmp` 无本轮 `pa-*`/`pg-*`/`pushgate-*` 目录残留；`web/escaped-test-link.txt` 不存在。

### §5.4 验收补记（W22-r2 实测后回填，闭合 codex round-1 P2）

- 修复内容（docs/reviews/codex-protected-push-approval-round-1.md P2：过期 pending 永不回收，单租户可耗尽全局审批容量）：创建前过期 pending 转终态回收（广播 resolved）、同会话相同待决 facts 去重返回既有 pending ID、单租户 pending 上限（缺省 64，拒绝方向安全）、快照/listPending 不列过期、`dropSession` 在 session.end 摘表与空闲回收两处接线。全局上限 256 与「满且无终态可淘汰 → 拒绝创建」不变。
- `npm run typecheck`：exit 0。
- 改动测试单跑（timeout 300 + `--test-timeout=60000`，r2 后新鲜实测）：gitproxy-push-approval **21/21**（r2 +5：同 facts 去重返回同一 ID / 快照不列过期 / TTL 后容量恢复 / 租户 A 饱和不阻断 B（跨会话共享配额）/ 会话销毁回收）、gitproxy-push-gate + gitproxy + receive-pack + four-eyes + deploy-manifests **129/129** —— 0 fail，全部自然退出。
- `npm run test:bounded`：**1264 tests / 1264 pass / 0 fail / 0 skipped / 0 cancelled**，settlement=natural_exit，exit 0（wall ≈133s；W22 基线 1259 → 净 +5：r2 五项容量与回收 unit）。
- 负面验证 2 组（r2，见 §4 末尾）：过期回收 sweep 置坏 / 去重置坏，均红后手工恢复（cmp 逐字节一致）后绿。
- 控制面镜像一次性重建（r2 全部源码改动后）：ImageID `sha256:8ce8c9b26c6d40e0294bbfd626fff650cba73e312baabc27e38b3bbd9d5ca820` → `scripts/container-smoke.sh perimeter-control-plane:smoke` **SMOKE-PASS** exit 0；供应链门禁 **PASS（失败数 0，豁免命中 4**：kubectl×3 + zlib will_not_fix，同批 expiry 2027-02-06**）**；产物 `docs/supply-chain/2026-11-13/` 同日覆盖，run-metadata `imageIdentities` 绑定最终 ImageID（control-plane=`8ce8c9b2…`、sandbox=`3970b179…` 未变）——§5.3 的 W22 初轮 ImageID `ac8a9beafa1b…` 被本轮取代，其证据只对旧镜像有效。
- k8s 集群演练：未跑（清单无变更，不涉及 kubectl 后端链路），如实记录。
- 资源：`ps` 无新增 PPID=1 的 mock-model/server/gitproxy-child/git/sleep 残留；`/tmp` 无本轮 `pa-*` 目录残留；`web/escaped-test-link.txt` 不存在。
