VERDICT: approve

评审范围：main @ faee0ff 的 W20 未提交改动，重点核验 r7；已阅读 round-6 与 w20-all.md 的 r7 要求。未修改源码、测试或其他项目文档，未重建镜像、未运行全量长测；仓库唯一主动写入为本报告。

## P1

未发现新的阻断项。内容检测、畸形 pack/EPIPE、取消及预算专项均通过。

## P2

无阻断项。round-6 P2#2 的正常路径孤儿泄漏已通过独立双平台批量探针确认修复；P2#1 按已披露、未发现租户可触发路径的部署侧残余接受。

非阻断措辞建议：`src/gitproxy/push-gate.ts:19` 历史 r4 注释仍有“一并收束，不残留”，`docs/handoff.md:68` 与 `docs/operations/production-readiness.md:14` 的历史 r6 回归摘要仍有“零后代”。场景是读者仅摘录历史摘要时，可能误认为覆盖“单独外杀组长”的异常；建议统一限定为“组长持组的已测正常/超时/取消/外杀直接 Git 场景”，或引用当前残余条款。当前源码 r7 注释、实现文档 §2 第7条及同一交接段后续 r7 说明已明确例外，因此不构成新的行为缺陷，也不据此阻断。不能声称所有旧绝对措辞均已逐字删除。

## 独立复验：read 控制管道及正常结算

- 源码 `src/gitproxy/push-gate.ts:135` 的组长脚本在状态回报后只关闭写端并执行 shell 内建 `read _ <&4`，不再启动外部常驻进程；Git/helper 显式关闭 fd3/fd4，stdin 的 `<&0` 保留。`settle` 的实际顺序为组杀（:418）→ 关闭控制管道（:419）→ 等组长 exit 回收（:424），保留1秒有界兜底；不把兜底说成每次返回均已确认回收。
- 自编内存探针包装真实 `spawn`、`process.kill`、控制管道 `destroy` 与组长 exit 事件；直接调用真实 `defaultRunGit(['--version'])`，每次预算2000ms。未使用仓库批量 fixture 作为独立证据，也未 mock Git 行为。3次预热后清空观测集，串行执行60次，返回后等待150ms，按捕获的精确 PGID 检查全部成员。
- **macOS：60/60 code=0，timedOut=0，60个精确组全部零残留**。组长 PID/PGID 为82881至82999的本次记录集；用 `ps -axo pid,ppid,pgid,command` 按集合过滤。进程 fd 数（lsof 数字 fd）预热后18、批后18，无增长。
- **最终 Linux 控制面镜像：60/60 code=0，timedOut=0，60个精确组全部零残留（含僵尸检查）**。以完整 ImageID 启动短容器，`--rm --network none`，无宿主挂载；在容器内读取 `/proc/*/stat` 精确匹配组号。fd数（`/proc/self/fd`）19→19。
- 两端每次调用均观测到 `SIGKILL → control-close → exit → returned`，无顺序违规、无挂起。退出后未观察到旧PGID的查询或再次组杀；这不是强迫内核实际复用PID的证明，所有权边界仍以组长未被回收为前提。
- 探针初版把3次预热也纳入顺序断言，却未给预热记录 returned，产生仅限预热的假失败；修正观测集后双端重新完整执行上述60次并通过。初版两端同样零残留、fd不增长。

## 外杀组长残余的接受依据

`src/gitproxy/push-gate.ts:397` 的 leaderGone 分支仍不向旧数值PGID发组信号，因此 round-6 的“仅杀组长、Git/helper继续持管道”残余并未被修复，本轮不把文档更新当作清理能力提升。`docs/implementation/protected-paths-residual.md:61`、`:69`、`:94` 已区分写端全关后的失败结算与仍持管道时的超时/取消结算，明确请求拒绝、名额释放，但后代可能继续存活，部署侧由Pod重启/资源上限兜底。

按当前部署边界，沙箱与gitproxy为不同Pod，不启用hostPID/共享宿主PID命名空间，沙箱无SA令牌且遵循restricted安全设置。租户shell的kill不能寻址gitproxy组长；推送的Git参数为代理固定操作，对象/ref不是可执行脚本文本，子进程不读租户的Git配置。现有证据没有给出租户单独SIGKILL控制面组长的路径。另需宿主/控制面执行权、容器逃逸或新的Git漏洞的假设不当作本轮已发现的租户触发链。资源耗尽仍可能导致Pod失败，文档已保留该服务级风险，不能解释为单请求累计资源隔离保证。

因此接受该残余，批准限于当前部署隔离前提与W20范围，不代表生产集群已验证或任意外部故障下都能零后代。

## 回归与供应链

- 所有验证命令有 `timeout 600`；Node测试均加 `--test-timeout=60000`。
- `npm run typecheck`：通过。
- `tests/gitproxy-push-gate.test.ts tests/deploy-manifests.test.ts`：**76/76通过**，约49.1秒自然退出（push-gate 39项）。覆盖异形调用、伪造基线、refspec/SHA/tag、merge与中间历史、stdout越限、unborn、路径归一化、落盘异常、4MiB畸形pack/EPIPE、真实helper挂起、客户端取消、总预算、外杀直接Git、组长持组、无关组隔离、超大定时器及30次批量回归。
- `tests/gitproxy.test.ts tests/demo-e2e.test.ts`：**35/35通过**，约3秒自然退出。
- `tests/protected-paths-docker.test.ts` 仅筛选“控制面镜像内|ulimit”：**2/2通过**，核验限额读回、文件越限及设置失败不启动Git。
- 本机 `perimeter-control-plane:smoke`、run-metadata 与Trivy Metadata.ImageID一致：**sha256:f6e8a1ef20107c21b9fdd12d35e782c8028391cf9ee297d531120f7f1dcf2cd9**。镜像内 `push-gate.ts` / `server.ts` SHA-256 与工作区逐一相同，分别为85b2d2e6…、bbde7fcc…。
- 2026-11-12扫描归档tar的OCI manifest指向上述f6e8a1ef配置。使用原钉定Syft镜像、禁网、只读挂载既有tar复验：生成的SBOM容器版本与存档均为e0026c8a…，5191个组件的type/name/version/purl集合一致。此Syft版本字段不等同Docker ImageID，不能直接把不同字段当身份漂移。禁网下版本检查报无法访问更新服务，扫描本身退出0并完成上述对照。
- 离线重跑现有 image-supply-chain-gate（无summary-out）：**PASS，失败数0、豁免命中4**。未更新漏洞库、未重扫Trivy、未验证registry或生产集群。控制面Git漏洞、审批绑定未实现、硬链接FS面及累计资源配额等已披露残余继续保留。
- production-readiness第7项最终身份已更新f6e8a1ef；其中758d078e/635799d1明确是历史轮次。progress的S2与顶层nextTask均同步r7/f6e8a1ef；handoff和实现记录包含r7机制及外杀残余，无round-6所指出的nextTask停留r5问题。

## 收尾

未发现新增PPID=1的sleep/git/mock-model/server/gitproxy-child；所有本轮短容器已自动删除，原有4个Kubernetes容器保留。探针经stdin运行，未新建脚本或探针目录。deploy-manifests现有审计CLI用例留下3个本轮临时目录（HIMgXR/V3WOz1/yg5VbY），已核对时间及内容并逐一清理，未修改测试或删除历史目录。`/tmp`存量pg-V*.ts/pushgate-r4.ts未动；`web/escaped-test-link.txt`不存在。测试自然退出，测试监听随进程释放；无提交、无push。
