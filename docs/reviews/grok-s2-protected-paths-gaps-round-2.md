# Review：s2-protected-paths-gaps（round 2，修复轮复审）

- 审查者：grok（只读）
- 日期：2026-10-23
- 对象：工作区相对 HEAD 的未提交 diff（round-1 approve 后的修复轮：P2-1/P2-2/P2-3；P2-4 按协调者指示另行走归属流程）
- 上轮：`docs/reviews/grok-s2-protected-paths-gaps-round-1.md`（verdict: approve，4 项 P2）

## 结论

`VERDICT: approve`

round-1 采纳的三项 P2 均已真实闭合，非转抄、逐条独立核实：

- **P2-1（init 失败清残留 `.git`）**：`#initOnHost` 失败路径补 `rmSync(workspace/.git, {recursive, force})`（`src/gateway/session.ts:397`），与 `#cloneOnHost:381` 失败语义对称，「init 半途失败 → durable 重启判真跳过 → 残缺仓库带病启动」的链条被切断。钉子 `tests/session-host-git.test.ts` 用 PATH shim 造出 `.git/HEAD` 后 exit 1，走真实失败路径；不清残留则首断言（`.git` 不得存在）必失败，断言可失败性成立。
- **P2-2（通配符展开跳过 `.git` 子树）**：`expandWildcardMounts` 的 visit 对顶层 `.git` 整体 `continue`（`src/gateway/protected-mounts.ts:325`），确定性目标照常覆盖 `.git/config`、`.git/hooks`。新增单元在 `.git/refs/heads/main.tf` 等三处预置 `*.tf` 形态内部文件，断言 `.git` 下仅 config/hooks 两项挂载——禁用跳过则该 deepEqual 必失败。
- **P2-3（宿主 git 协议面锁死）**：`runHostGit` 单点前置 `-c protocol.ext.allow=never -c protocol.file.allow=never`（`src/gateway/session.ts:95`），clone/init 两个调用方同形状。file:// 用例以真实本地上游构造（不做上游则失败原因退化为「仓库不存在」，钉不住协议面——构造正确）；本机 git 2.54.0 默认允许 file 直传克隆，移除旗标该用例必红（Break C 的可失败性成立）；ext:: 用例为「未来 git 默认放开」的回归钉子，payload marker 断言纵深有效。选 `never`（比上轮建议的 `user` 更严）；「锁死不误伤」由既有真实拓扑正控覆盖（demo-e2e C3 经代理真实 clone、wiring R74/R78），本轮全量含之。

### 独立验证（非转抄实现记录）

- `npm run typecheck` exit 0；`npm test` **898 tests / 898 pass / 0 fail / 0 skipped / 0 cancelled**，exit 0（墙钟 ≈131s），与记录宣称一致。898 = round-1 基线 894 + 新增 4（session-host-git 3 + 通配符 `.git` 单元 1），账目相符。
- 本机 docker 在位（29.8.2）且 `perimeter-sandbox:test` 镜像存在，skipped=0 说明真实容器红队（含 clone/init 流形 r7/r8）本机实跑；跑后 `docker ps -a` 零容器残留。
- `#start` 顺序核实：写沙箱 HOME → prepare → **宿主侧 clone/init**（`existsSync(.git)` 门控，kubectl 除外）→ 打开执行环境；launch 派生挂载时 `.git` 已就位，三种流形同一条挂载路径（`execution-backend.ts` 已删 repoUrl 整体让位）。
- 审计与凭据面复核：`repo.clone`/error 审计 summary 均为固定类别文案，repoUrl/重写 URL 不入日志；`runHostGit` 环境白名单（PATH/HOME/GIT_TERMINAL_PROMPT/GIT_CONFIG_NOSYSTEM/可选 GIT_TEMPLATE_DIR）、stdout/stderr 丢弃、timeout killpg 整组杀、`--` 分隔防选项注入，均在上轮核实基础上未回退。
- 断言可失败性按只读结构分析：Break A（置空挂载）→ r7/r8 与两个 e2e 的 `BREACH:*` 探针击穿；Break B（禁会话层 init）→ init 流形 e2e 的 `existsSync(.git/config)` 失败；Break C 如上。实现记录 §修复轮的三轮负面验证描述与测试结构自洽（本轮受只读约束未亲手复破守卫）。
- progress S2 的 evidence/missing/nextTask 与本轮实测一致：898/898、typecheck 0、三项 P2 闭合各带 Break 实证、kubectl 互斥与真实集群维持 external_blocked 未虚报闭合。

### 边界与残余（如实性抽查）

- 「宿主 git 解析不可信仓库对象，解析面从沙箱移至网关」已写入实现记录 §6.7，与 P2-3 建议一致。
- launch 后新建通配符文件无 FS 面（词法策略 + path-guard）的边界在 README、模块头、记录 §6.2 三处一致，未过度宣称。
- `redteam-e2e.test.ts` 把「`.git` 不存在」改为实质副作用断言（HEAD 在位、unborn 无 `refs/heads/main`、无 `refs/remotes`）的理由成立：init 流形下 `.git` 必然在位，新断言仍能捕获真实 push/写副作用。

## 问题列表

本轮未发现 P0/P1 问题。以下 P2 均不阻断 approve。

### P2-5 kubectl 流形的容器内 `#clone` 未同步协议锁死（对称性）

- 文件:行：`src/gateway/session.ts:366-374`（对照 `runHostGit:95`）
- 问题：宿主侧 clone 已 `-c protocol.ext.allow=never -c protocol.file.allow=never`，kubectl 流形保留的容器内 `#clone` 未加同款旗标。
- 失败场景：kubectl 部署的 repoUrl（服务端配置）为 `ext::`/file:// 形态时，在沙箱内以容器用户执行。沙箱内 agent 本就有 bash，增量收益近零；该流形真实集群验证本就 external_blocked。
- 建议：后续把同一组 `-c` 前置补到 `#clone` 的 exec 参数（对称、零风险），或在该流形的 external_blocked 记录里注明协议面依赖集群侧收敛。

### P2-6 通配符展开只跳顶层 `.git`，嵌套 `.git` 仍会被遍历

- 文件:行：`src/gateway/protected-mounts.ts:325`（`rel === ".git"` 仅匹配顶层）
- 失败场景：仓库内容无法携带 `.git` 路径（git 拒绝跟踪），clone/init 流形下不可达；仅平台预置工作区手工放入嵌套仓库时，其内部 `*.tf` 形态文件可能被展开成 RO。方向无害（只读、路径在 workspace 内），仅可能干扰嵌套仓库自身写。
- 建议：可改为按路径段跳过（任一祖先段为 `.git` 即跳过）；不紧急。

### P2-7 上轮 P2-4（无关未跟踪文件）仍在工作区

- 文件:行：`pi_durable_flutter_collaborative_architecture.md`（仓库根，约 48KB）
- 问题：与本工作包无关的文档仍未移出；协调者若 `git add -A` 提交本包会把它一并带上。
- 建议：提交本工作包时显式排除该文件（round-1 已定其归属另行走流程，此处仅提醒）。

## 非阻断观察

- `expandWildcardMounts` 的扫描上限（MAX_WILDCARD_SCAN=100_000）超限留固定类别 skipped 原因、命中目录整体挂载不再下探、lstat 拒 symlink、`addIfMountable` 复用确定性目标同一套 `validateSegments`——安全校验单一来源，未见旁路。
- `pathGlobToRegex` 锚定（`^…$`）+ 大小写不敏感，`**/` 零层命中根部，与策略引擎同匹配器（单一来源达成简报「由 policy 单一来源派生」要求）。
- stub 预创建现同样作用于 clone 流形（克隆后缺失的确定性目标补空文件 RO）——与预置流形既有行为一致，属收口的预期含义。
