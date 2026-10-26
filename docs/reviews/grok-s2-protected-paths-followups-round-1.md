# Review：s2-protected-paths-followups（round 1）

- 审查者：grok（只读）
- 日期：2026-10-26
- 对象：工作区相对 HEAD 的未提交 diff（round-2 P2-5/P2-6 修复；P2-7 维持归属另行走流程）
- 上轮：`docs/reviews/grok-s2-protected-paths-gaps-round-2.md`（verdict: approve，3 项 P2）

## 结论

`VERDICT: approve`

round-2 的两项 followups 均已真实闭合，对称无回退：

- **P2-5（kubectl 容器内 `#clone` 协议锁死）**：`src/gateway/session.ts:431` argv 前置
  `git -c protocol.ext.allow=never -c protocol.file.allow=never clone -q -- <repoUrl> .`，
  与宿主侧 `runHostGit`（`src/gateway/session.ts:105`）同值同序同位置（`-c` 经
  GIT_CONFIG_PARAMETERS 传入传输子进程，容器内与宿主侧同机制同信任）。insteadOf 重写目标为
  gitProxyUrl 的 http/https 形态（`sandbox-config.ts:69`），新旗标不误伤真实代理 clone；
  `ext::`/`file://` 传输与本地路径克隆（protocol.file 同覆盖裸本地路径）在容器内一并拒绝，
  服务端配置的 repoUrl 形态不再在沙箱多开宿主 FS/命令执行口子。失败清 `.git`、审计
  `repo.clone` 固定类别文案、repoUrl 不入日志均未回退。
- **P2-6（通配符展开跳过任意层级 `.git`）**：`src/gateway/protected-mounts.ts:325` 由
  `rel === ".git"` 改为 `name === ".git"`，在 lstat/递归之前按当前路径段整体 `continue`，
  嵌套仓库子树天然不可达；确定性目标 `.git/config`、`.git/hooks` 走独立派生路径不受影响。
  关键点核实：`validateSegments` 的 FORBIDDEN_RELS 只禁顶层 `.git` 本体，嵌套 `.git` 段本会
  放行——因此「改回只匹配顶层必红」成立，负面验证可失败性成立。

## 独立验证（非转抄实现记录）

- `npm run typecheck` exit 0；`npm test` **919 tests / 919 pass / 0 fail / 0 skipped /
  0 cancelled**，exit 0（墙钟 ≈133s），与实现记录/progress 宣称一致。
- `node --test tests/session-host-git.test.ts` → 4/4（本包净增 1：3→4）；
  `node --test tests/protected-paths-docker.test.ts` → 21/21（既有用例扩展，条数不变）。
  与负面验证记录的「pass 3/fail 1」「pass 20/fail 1」总数自洽。
- 真实容器红队本机实跑（skipped=0，需 docker 的用例未跳过），跑后 `docker ps -a` 零容器残留；
  `git status` 跑前跑后一致，无测试残留落进工作区。
- 断言可失败性（只读结构分析）：
  - P2-5：deepEqual 钉死**全部** argv（值、顺序、次数、唯一一次 exec）——删旗标、挪到
    `clone` 之后、多次 exec、漏发 clone 任一回归均必红；`repo.clone` 审计断言钉住 exit 0
    成功路径（若走失败路径，fake env 无 `remove` 实现会抛错、kinds 断言必红）。
  - P2-6：断言改为按路径段过滤（`rel.split("/").includes(".git")`）+ `sub/keep.tf` 正控。
    policy `**/*.tf` 经 pathGlobToRegex 的 `(?:[^/]*/)*` 零层前缀命中 `sub/keep.tf`，正控
    成立；旧代码下 `sub/.git/x.tf`、`sub/.git/objects/y.tf` 会经 validateSegments（返回
    "ok"）与 coveredPrefixes（`.git/config/`、`.git/hooks/` 不前缀匹配）进 mounts，
    deepEqual 必红。
- 实现记录与 progress 只写有证据的事实：919/919、typecheck 0、净增 1 均独立核实；测试总数
  相对 906 的其余增量如实标注「未在本包核对账目」；kubectl 真实集群维持 external_blocked
  未虚报闭合；P2-7（仓库根无关未跟踪文件 `pi_durable_flutter_collaborative_architecture.md`）
  如实声明不在范围并给出提交时显式排除的指令。

## 安全面复核（本工作包重点：网关宿主侧命令攻击面）

- 本包未新增任何网关宿主侧命令：P2-5 是沙箱容器内 exec 的 argv 加固（攻击面收窄），
  P2-6 减少进入容器的 RO 挂载面。`runHostGit` 的 detached+整组杀、环境白名单
  （PATH/HOME/GIT_TERMINAL_PROMPT/GIT_CONFIG_NOSYSTEM/可选 GIT_TEMPLATE_DIR）、
  stdout/stderr 丢弃、timeout killpg、`--` 分隔防选项注入全部未动。
- 凭据面：repoUrl 为上游原始 URL 进 argv，无凭据（凭据经沙箱 HOME 的 .gitconfig insteadOf
  注入，与改动前一致）；审计 summary 固定类别文案，无新增泄漏面。
- 嵌套 `.git` 跳过方向为收窄：被跳过的原本只是「RO 挂载干扰嵌套仓库自身写」，无保护丢失。

## 问题列表

本轮未发现 P0/P1 问题。以下 1 项 P2 不阻断 approve。

### P2-1（超出简报范围的加固建议）容器内 clone 的 timeout 预算无回归钉

- 文件:行：`tests/session-host-git.test.ts:116`（对照 `src/gateway/session.ts:431`）
- 问题：新钉子的 deepEqual 只钉 argv，exec 的 options 里 `timeout: cloneTimeoutMs ?? 30_000`
  未被断言；未来回归删掉该 timeout 不会变红，容器内 clone（kubectl 流形）可在会话启动期
  无界挂起。dirty 指纹修复轮已有「全部指纹 exec 带正 timeout」守卫先例。
- 建议修复：fake env 记录 exec 的第二个参数并断言为正 timeout（对齐指纹套件做法），
  下一轮顺手补上即可。

## 非阻断观察

- kubectl 流形 start 链路核对：prepare 与宿主侧 clone/init 均按 `kind !== "kubectl"` 跳过，
  fake env 全程只收到一次 exec（clone），随后因 wiring 缺 modelGatewayUrl 走「缺少可信网关
  模型配置」失败收尾——测试前提与生产代码路径一致，断言不受启动失败收尾干扰。
- MAX_WILDCARD_SCAN 计数在 `.git` skip 之前自增，与改动前语义一致；`.git` **文件**
  （worktree/submodule 指针）同样被跳过，行为无害。
- 大小写变体（如 `.GIT` 目录）不在 skip 之列，属改动前既有行为且方向为多挂 RO（无放宽），
  未在本包改动范围。
- 5 个修改文件 + 2 个新增未跟踪文件的 diff 全量过目，无无关代码重排；`config/policy.yaml`
  与 `runHostGit` 零改动。
