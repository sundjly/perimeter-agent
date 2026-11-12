VERDICT: changes_requested

评审范围：main @ faee0ff 的 W20 未提交改动。仓库内唯一写入为本报告；未修改源码、测试或既存文档，未重建镜像、未运行全量长测。独立探针仅在 /tmp，真实客户端 → GitCredentialProxy → 本地 smart-HTTP 上游；探针复用了测试的建仓/认证助手，失败场景由评审独立构造。

## P1

### 1. 最终树相同不代表没有保护内容出站，提交历史可直接绕过

- 位置：`src/gitproxy/push-gate.ts:352`。
- 失败场景：从上游 main 新建并提交 `hidden.tf`，随后删除并再次提交，再 push main。最终树与上游相同，diff 为空，代理放行。真实探针结果：`pushCode=0`、上游 main 推进，且在上游执行 `git show <中间提交>:hidden.tf` 可以读到 `SECRET-HISTORY`。因此并非只是没有列出路径，而是保护内容已经离开沙箱。
- 建议：最终树差异之外，检查实际新增可达提交的树/相对父提交差异，覆盖中间提交新增后删除、修改后还原和合并历史；排除范围只能来自可信目标上游已有对象。多 ref 取并集，不能因 tip 净差异为空宣称干净。同步修正文档与 progress 的“实际发送对象全被检测/保护内容无法出站”声明。

### 2. stdout 超限静默截断，丢失尾部保护路径后仍放行

- 位置：`src/gitproxy/push-gate.ts:202`、`:215`、`:354`。
- 失败场景：构造 20,000 个普通文件名（每个 253 字节，全部复用同一小 blob），最后加 `zzz.tf`。每条普通 name-status 记录为 256 字节，总输出超过 4MiB，但路径数低于 50,000。执行器丢弃后续输出，仍返回 code=0；截断恰落在记录边界时解析完整，`zzz.tf` 从未参与匹配。真实代理探针 `pushCode=0`、上游推进、审计 allow。该构造不需要大文件或大 pack。
- 建议：stdout 首次超限立即标记失败并终止子进程，返回明确超限状态；调用方必须拒绝，不能靠末尾记录是否完整推断溢出。补“完整记录边界溢出且保护路径在尾部”的真实回归。

### 3. HTTP body 预算没有约束 Git 对象解压，服务级资源边界不完整

- 位置：`src/gitproxy/push-gate.ts:329`、`:335`、`:336`；`src/gitproxy/server.ts:1098`；`deploy/control-plane.yaml:533`。
- 失败场景（代码证据，未运行破坏性炸弹）：ByteBudget 只限制 HTTP 解码后的 PACK 字节，不限制 pack 内 zlib 解压后的对象体积、对象数量或 delta 工作量。index-pack 直接处理租户提供的 pack；基线 fetch 也可拉取无大小边界的完整历史。512Mi Pod 内存限制和 1Gi emptyDir 是整服务失败/驱逐边界，不能保证单请求失败并保住代理。请求全寿命截止信号未传入 scanReceivePack；逐条 ref、逐个 Git 命令可继续消耗各自 30s 预算。另在第 335、336 行重复 index-pack，首次执行的失败/超时被丢弃。
- 建议：对解析工作设置可执行的单请求内存、磁盘/对象展开、对象数量和总时间边界；隔离 worker 并发，资源耗尽只拒绝当前请求；统一传播 deadline/客户端取消并收束子进程树。删除重复 index-pack，首次失败即拒绝。配置 pushGateTmpDir 时也应传入 scanner（目前内层 bare 仓库仍用系统 tmpdir）。不能把压缩后字节上限表述成解压炸弹防护。

## P2

### 4. 空仓库首推普通文件必被拒，与空树回退承诺矛盾

- 位置：`src/gitproxy/push-gate.ts:151`（全零 OID 拒绝分支）；`:285`。
- 失败场景：真实空 bare 仓库的 advertisement 含全零 OID `capabilities^{}`。解析器先拒绝，永远到不了空树基线。独立探针仅提交 plain.txt，push 退出 1，审计 `advertisement-parse-failed`。初始化新仓库这一正常工作流被阻断。
- 建议：严格识别 Git 合法 unborn/空仓库 advertisement，使用空树基线；普通首推应成功，首推 deploy.tf 应在内容检测处拒绝。不要笼统允许任意全零 ref。

### 5. 落盘失败没有覆盖整个临时目录生命周期的清理

- 位置：`src/gitproxy/server.ts:1053`、`:1054`、`:1084`、`:1089`。
- 失败场景（代码证据）：第二次 open 失败时，第一次打开的 bodyHandle 不在 finally 内；write 因 ENOSPC/EIO 抛错时虽然关闭文件，但不调用 cleanupTmp、cancelSource 或解除 bodyLifetimeTimer。外层 handle 的固定错误响应不能清除此处的临时目录和完整推送内容。磁盘额度越界恰是本部署可达的失败形态，重试会进一步堆积残留。
- 建议：从 mkdtemp 后立即建立总 finally，覆盖打开文件、写入、扫描及交接前异常；失败时关闭已打开的句柄、取消来源、解除计时器、删除目录。仅成功交接给转发阶段后转移清理责任。增加第二次 open 和中途 write 失败注入验证。

### 6. 只复用正则，没有复用 policy 的路径归一化

- 位置：`src/gitproxy/push-gate.ts:371`；参照 `src/policy/engine.ts:125`、`src/policy/glob.ts:73`。
- 失败场景：Linux/Git 路径 `x\Dockerfile.prod` 经 policy.normalizePath 变成 `x/Dockerfile.prod`，命中 `**/Dockerfile.*`；代理直接拿原始路径匹配，不命中。真实探针 push 退出 0、上游推进。大小写不敏感已由同一正则覆盖，但归一化契约仍不一致。
- 建议：匹配时采用 policy 相同的规范化语义，审计保留原始路径；或统一调整两端规则并明确字面反斜杠语义，不能继续声称行为一致。

## 已核验、部署与限制

- `timeout 600 npm run typecheck` 通过。
- `timeout 600 node --test --test-timeout=60000 tests/gitproxy-push-gate.test.ts tests/deploy-manifests.test.ts`：53/53，通过，约 49s。独立探针共 5 项（历史泄漏、stdout 截断、空仓库、tags+漂移、归一化），都完成预期观测。
- 重新运行真实链路用例确认：git -C、--no-pager、命令行 alias、最小环境 sh 包装、伪造 refs/remotes、payload:main、--all、显式 SHA、merge 新增 merge.tf 均拒绝且所检查的上游 main 不推进。既有用例的 env-i 语义由 spawn 最小环境模拟，并没有另执行 env 二进制。额外独立验证 `push --tags`，以及 pack 落盘后、扫描 Git 初始化前把本地 main 改回干净 OID，均被代理以 protected-paths 拒绝。冻结实际请求字节这一方向正确；不代表 P1 #1/#2 已解决。
- 正常普通文件推送、默认分支 tip 上创建分支及纯删除通过。多 ref 中含保护分支的既有用例拒绝，但既有测试主要检查 main，没有逐一断言所有 ref 与对象库零变化。未独立穷举重命名、文件/目录、符号链接、gitlink、恶意二进制路径；代码的两树 diff、无 -M 方向覆盖通常的新增/修改/删除及类型变化，不能把这一静态判断写成全部实测。
- advertised refs 通过代理凭据取得，不使用沙箱 refs/remotes。更新时未要求 cmd.oldSha 等于 advertisement OID；通常由上游 receive-pack 的 old-OID CAS 拒绝陈旧请求，不是仅此即可断言绕过。advertisement 与按 refname fetch 之间发生变化，旧对象缺失时 rev-parse 拒绝；仍建议显式核对取回的 OID/命令 old OID、在漂移时拒绝，减少证明依赖。创建对默认分支、删除跳过的设计已披露；删除跳过也不等于验证了任意附加 pack 的内容。
- Git 通过 argv spawn，old/new 先由协议解析为 SHA，临时 bare 仓库独立；白名单环境设置 HOME、禁用 system/global 配置、禁交互，不继承 GIT_DIR/GIT_CONFIG_COUNT 等。未检出原始 blob 内容进入日志的路径。allow 后从同一 bodyPath 转发，代码上保持已解码 receive body 字节；没有另外做逐字节捕获比对，也没有重跑全部 gzip 边界套件。
- production 入口缺 POLICY_FILE 会在 listen 前抛错；不可读/非法文件失败。ConfigMap 只读挂载及 env 对齐；/tmp 改为磁盘 emptyDir 合理，但 512MiB body 双副本已接近/达到 1Gi，尚未计入基线和对象，不能承诺最大合法 body 一定成功。
- 供应链以 2026-11-12 归档离线重算：PASS、失败 0、阻断性豁免命中 4。run-metadata、Trivy Metadata.ImageID、本机 docker image inspect 一致：控制面 `sha256:59ed12e9ebf80490356e6b90b4fc12eb74b0370d5b2bc8dbf919794c7010025f`，沙箱 `sha256:3970b179ecba534c2773e1f49e3faac0abfef4f89badf524c90a5c7a262158f3`。未刷新漏洞库、未重扫、未验证 registry digest 或集群正在运行这些镜像。
- 新增三条 Git HIGH 已如实承认网关解析不受信 pack，不是以“租户接触不到”豁免。按归档描述，三项分别涉及三方 merge、递归 submodule clone、fast-import，当前调用链没有直接调用这些功能，不能仅凭包命中认定已可 RCE；也不能凭未调用这些命令证明所有旧 Git 解析风险消失。无修复版本 HIGH 本来不阻断当前门禁，因此新增 allowlist 是到期跟踪，不是 PASS 的额外安全保证。优先评估复用已修复 Git 2.54.1 的隔离解析 worker/受支持发行版或固定校验的构建产物；本轮未在线核验 Debian/backports 当前可用版本，不声称一定存在可直接 apt 安装的替代品。
- 2026-11-11 是旧控制面 ImageID 的历史证据，应保留并注明被 2026-11-12 取代；当前部署结论只引用新目录，不能混用旧目录的扫描/冒烟证明新镜像。无需删除历史归档。
- 命中即拒绝、不实现审批绑定的 KISS 取舍，文档与错误响应基本如实；Git CLI 不显示 403 body 的残余也已披露。硬链接历史篡改的能力声明已收窄，部署侧预防仍是解锁条件。第 1、2 条绕过修复前，production-readiness/progress 的出口闭合表述仍不可接受。
- 本轮没有创建容器；测试及上游 fixture 进程均已自然退出。专项测试助手遗漏删除 pg-proxy-* 审计目录，本轮所建目录与 /tmp 独立探针已清理；未动既存其他目录，未遗留监听服务或 web/escaped-test-link.txt。
