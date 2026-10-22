# Review：s2-protected-paths-gaps（round 1）

- 审查者：grok（只读）
- 日期：2026-10-23
- 对象：工作区相对 HEAD 的未提交 diff（9 个修改文件 + `docs/implementation/s2-protected-paths-gaps.md` 新增）

## 结论

`VERDICT: approve`

两项 progress 缺口均已按简报要求闭合：clone/init 两条工作区创建路径收口到会话层宿主侧、先于执行环境启动（`.git/config`、`.git/hooks` 三种流形同一条挂载派生路径）；通配符 deny_paths 由 policy 单一来源（`pathGlobToRegex` 同一匹配器）对 launch 时已有文件展开挂载。未发现安全边界放宽。实现记录与 progress 只写有证据的事实，与本轮独立复核一致。

### 独立验证（非转抄实现记录）

- `npm run typecheck` exit 0；`npm test` **894 tests / 894 pass / 0 fail / 0 skipped**，exit 0（与记录宣称一致；skipped=0 说明真实容器红队含 clone/init 流形 r7/r8 本机实跑）。
- `repoUrl` 客户端不可达已核实：`create` 命令只含 `operationId`/`requestHash`（`src/protocol/types.ts:111`），`Session` 的 repoUrl 全部来自 `Gateway` 构造配置（`server.ts:1370`）；gitGrants 配置时 `scmGrantRepo` 强制 https/http、无 query/hash、须登记（fail-closed）。
- 沙箱 HOME `.gitconfig` 只含 insteadOf 重写、user 身份、空 credential helper（`sandbox-config.ts`）——宿主 git 无 filter、无 hooksPath、无凭据 helper 可借道；`GIT_CONFIG_NOSYSTEM=1` 隔离系统配置；stderr/stdout 丢弃（重写 URL 含 grant 串不进日志）；超时 killpg 整组杀；`--` 分隔防 `-` 前缀 URL 注入（`tests/git-e2e.test.ts:292` 既有钉子）。
- 断言可失败性按只读分析确认：Break A 置空挂载后 r7/r8 的 `BREACH:*` 探针会真实写穿并使 assert 失败；Break B 禁用会话层 init 后 e2e 的 `existsSync(.git/config)` 断言失败。实现记录 §4 的两轮负面验证与测试结构自洽（本轮受只读约束未亲手复破守卫）。
- kubectl 流形未动（挂载面在 pod 模板），互斥残余如实标 external_blocked；hardlink 残余如实记录未声称闭合；launch 后新建通配符文件无 FS 面（词法策略 + path-guard 覆盖）的边界声明如实。

## 问题列表

### P2-1 `#initOnHost` 失败不清理残留 `.git`（与 `#cloneOnHost` 不对称）

- 文件:行：`src/gateway/session.ts:381-388`（对照 `#cloneOnHost` 的 `session.ts:378`）
- 问题：clone 失败路径 `rmSync(join(workspace, ".git"))`；init 失败只抛错，半途残留的 `.git` 留在原地。
- 失败场景：init 超时/中途失败 → durable 会话重启时 `#start` 的 `existsSync(.git)` 判真跳过 init，缺失的 `.git/config` 被 stub 空文件补齐并 RO 挂载，工作区带残缺仓库启动（多数 git 操作怪异失败）。init 是本地快操作，概率低。
- 建议：init 失败路径同样清 `.git`，恢复与 clone 流形的失败语义对称。

### P2-2 通配符展开下探 `.git` 内部，可能 RO 挂载 git 内部文件

- 文件:行：`src/gateway/protected-mounts.ts:305-334`（`visit` 未排除 `.git` 子树）
- 失败场景：仓库含合法的 `*.tf` 形态分支名（如 `main.tf`，ref 名不禁止）→ `.git/refs/heads/main.tf` 与对应 reflog 命中 `**/*.tf` 被 RO 挂载 → 容器内该 ref 的更新/reflog 追加 EROFS 失败；同时消耗 `MAX_WILDCARD_SCAN` 预算。安全上无害（只读、路径在 workspace 内）。
- 建议：walk 跳过 `.git` 子树（确定性目标已覆盖 `.git/config`、`.git/hooks`），语义更保守且省预算。

### P2-3 宿主侧 git 把不可信仓库对象的解析面从沙箱移到网关宿主（建议补协议纵深 + 记录一句残余）

- 文件:行：`src/gateway/session.ts:88-113`（`runHostGit`）、`376-379`
- 问题：容器内 clone 时恶意仓库的 packfile/对象解析发生在沙箱；移到宿主后同一解析面落到网关进程权限。仓库内容侧的既有执行向量已核查封闭：filter 未在 config 定义（`.gitattributes` 单独无效）、hooks 仅模板 sample、submodule 不递归、fsmonitor/hooksPath 未配置。剩余面是 git 二进制解析漏洞类（同源风险，隔离层级变薄）与协议面：`gitGrants` 未配置的部署里 repoUrl 无协议校验，配置层的 `ext::`/`file://` 形态会以网关权限执行（此前在沙箱内）。
- 失败场景：需要部署配置本身恶意/被攻破（此时网关已整体失守，策略文件、workspaceRoot 同权重的攻击面），或宿主 git 存在解析类 CVE。均非客户端可达路径（repoUrl 仅服务端配置）。
- 建议（纵深，非阻断）：宿主 clone 传 `-c protocol.ext.allow=never -c protocol.file.allow=user`，或 clone 前做 https/http 白名单；实现记录 §6 补一句「宿主 git 解析不可信仓库对象，解析面从沙箱移至网关」的如实声明。

### P2-4 无关未跟踪文件混在工作区

- 文件:行：`pi_durable_flutter_collaborative_architecture.md`（仓库根，1002 行）
- 问题：与本工作包无关的文档（Pi Durable + Flutter CRDT 架构），不在简报范围。
- 失败场景：协调者按 `git add -A` 提交时混入无关内容。
- 建议：提交本工作包时排除该文件，另行走它的归属流程。

## 非阻断观察

- 通配符展开的「只覆盖 launch 时已有文件」残余（`protected-mounts.ts` 模块头与实现记录 §6.2）与 README 边界条目一致，未过度宣称。
- `redteam-e2e.test.ts` 把「`.git` 不存在」改为实质副作用断言（unborn HEAD、无远端引用）的理由成立，新断言可失败。
- `docs/implementation-progress.json` 的 evidence/missing/nextTask 措辞与本轮独立验证结果一致（894/894、typecheck 0、external_blocked 分项如实）。
