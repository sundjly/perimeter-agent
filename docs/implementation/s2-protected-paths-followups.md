# 实现记录：s2-protected-paths-followups（P2-5 / P2-6）

- 日期：2026-10-26
- 依据：docs/reviews/grok-s2-protected-paths-gaps-round-2.md 的 P2-5、P2-6（round-2 verdict: approve，两项均不阻断）
- 范围：KISS 最小改动，不新增依赖，不动四个 Pi 包版本，不改授权/出口/审批/策略语义。

## 改动

### P2-5：kubectl 流形容器内 `#clone` 补协议锁死旗标（对称性）

- `src/gateway/session.ts` `#clone`：exec argv 由
  `["git", "clone", "-q", "--", repoUrl, "."]` 改为
  `["git", "-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", "clone", "-q", "--", repoUrl, "."]`，
  与宿主侧 `runHostGit`（同文件 :105）完全同款、同顺序前置。doc 注释补一句对称性说明。
- 语义：kubectl 流形的服务端配置 repoUrl 若为 `ext::`/`file://` 形态，容器内 git 同样拒绝
  传输；该流形 FS 面收口仍依赖 pod 模板，真实集群维持 external_blocked（不虚报闭合）。

### P2-6：通配符展开跳过任意层级的 `.git`（不只顶层）

- `src/gateway/protected-mounts.ts` `expandWildcardMounts` 的 visit：`if (rel === ".git") continue`
  改为 `if (name === ".git") continue` —— 按当前路径段判定，任一层级的 `.git` 目录均不下探
  （跳过下探后其后代天然不可达，无需逐祖先检查）。模块头与函数边界注释同步改写为
  「任意层级（含嵌套仓库）」。

## 测试（均能失败）

- `tests/session-host-git.test.ts` 新增「kubectl 流形：容器内 #clone 必须前置与 runHostGit
  同款协议锁死旗标（P2-5 对称）」：fake kubectl 后端（`environment()` 返回记录 argv 的 fake
  env，`exists(".git")` 报缺席迫使 `#clone` 真实发起），deepEqual 钉死**全部** argv（含旗标
  位置与唯一一次 exec），并断言 exit 0 走 `repo.clone` 成功路径；`openSession` 增加可选
  `backend` 注入参数（缺省仍为 LocalBackend，既有用例不受影响）。
- `tests/protected-paths-docker.test.ts` 既有「通配符展开跳过 .git 子树」用例扩展为 P2-6
  场景：预置嵌套 `sub/.git/x.tf`、`sub/.git/objects/y.tf` 与同级正常文件 `sub/keep.tf`；
  断言改为按路径段过滤（`rel.split("/").includes(".git")`）后仅剩确定性目标
  `[".git/config", ".git/hooks"]`，且 `sub/keep.tf` 仍被展开。

## 负面验证（手工改坏 → 变红 → 手工恢复，未用 git 回退）

1. P2-5：临时删除 `#clone` argv 中的两个 `-c` 旗标 → `node --test tests/session-host-git.test.ts`
   新用例 ✖（deepEqual 不匹配），pass 3 / fail 1；恢复旗标后该文件 4/4 全绿。
2. P2-6：临时把跳过改回 `rel === ".git"`（只匹配顶层）→
   `node --test tests/protected-paths-docker.test.ts` 该用例 ✖（嵌套 `.git` 内部文件被展开进
   挂载清单），pass 20 / fail 1；恢复 `name === ".git"` 后该文件全绿。

## 验证命令与结果

- `npm run typecheck` → 退出 0。
- `npm test` → **919 tests / 919 pass / 0 fail / 0 skipped / 0 cancelled**，退出 0（墙钟 ≈132s）。
  本包净增 1 个测试（kubectl clone argv 钉子）+ 1 个既有用例扩展；总数相对此前记录（906）
  的其余增量来自其他已落地工作包，未在本包核对账目。

## 未解决风险 / 边界

- kubectl 流形的容器内 clone 真实集群行为仍 external_blocked（与 round-2 结论一致）：本包
  只保证 argv 对称，FS/挂载面收口依赖 pod 模板与集群侧验证。
- 嵌套 `.git` 跳过仅在通配符展开路径生效；git 本身拒绝跟踪 `.git` 路径，嵌套仓库只能经
  平台预置工作区手工放入，方向无害（原本也只是 RO 干扰）。
- review P2-7（仓库根无关未跟踪文件 `pi_durable_flutter_collaborative_architecture.md`）不在
  本包范围，仍未移出；协调者提交本包时请显式排除。
