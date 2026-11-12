# S2 protected-paths 缺口收口（clone/init 流形 + 通配符模式）

- 日期：2026-10-23；作者：Pi（工作包 w2-s2-protected-paths-gaps）
- 依据：progress S2.missing 两项（clone/repoUrl 绕过挂载、通配符模式未全覆盖）、`docs/handoff.md` §5「保护路径/敏感读」、`s2-protected-paths-slice-a.md` / `s2-path-guard-exec-helper.md` 的残余声明。
- 结论：progress S2.missing 第 1、2 两项**已闭合**（docker/local 后端，本地实测）；第 3 项（真实 Linux/K8s/CNI 出口）仍 external_blocked 不变。s2-protected-paths 的整体定级维持 partial 待真实集群实证。

## 1. 核实结论（先核实再修）

- **缺口 1 成立**：`DockerBackend.launch` 对 `repoUrl` 非空的会话整体跳过受保护挂载（`git clone` 需空目录），`Session.#clone` 又在容器启动**之后**才执行 → clone 后 `.git/config`、`.git/hooks` 与全部受保护路径在 FS 面裸奔；无 repoUrl 且 `.git` 缺席（空 init 流形）时 `.git/*` 条目被门控跳过，容器内 `git init` 新建的 `.git/config`、`.git/hooks` 同样可写。pre-seeded 流形（`.git` 先于启动存在）无此缺口。
- **缺口 2 成立**：`deriveProtectedTargets` 把 `**/Dockerfile.*`、`**/*.tf`、`**/*.tfvars`、`**/*.tf.json`、`**/.env.*` 如实列为 uncovered，挂载层零覆盖。工具层（write/edit/read + path-guard canonical 复判）经同一 policy 引擎匹配通配符，**本来就生效**（`pathGlobToRegex`，`**/` 匹配零层、canonical 的 `/workspace` 前缀命中 `**/` 前缀模式）——缺的是 FS/挂载层。
- 关键机制事实（真实容器 node:22-alpine + git 2.49.1 实测）：**RO 挂载只能在容器启动时附加**，而容器内 `git init`/`git clone` 必须写 `.git/config`（git 2.49 reinit 也会经 lockfile+rename 重写 config，RO 挂载上 fatal：`Resource busy`）——「先挂载后 init/clone」必然互斥。这正是原 residual 的结构性根源，收口必须**颠倒顺序**：git 工作区创建先于执行环境启动。

## 2. 方案（在现有机制上收口，不新造机制）

### 2.1 会话层：git 工作区创建移到宿主侧、先于启动（`src/gateway/session.ts`）

- 新增 `#cloneOnHost(home)`（docker/local + repoUrl + `.git` 缺席时）：在宿主 workspace 上跑 `git clone -q -- <repoUrl> .`。凭据边界与容器内同一套——只给 `PATH/HOME/GIT_TERMINAL_PROMPT=0/GIT_CONFIG_NOSYSTEM=1`，insteadOf 重写读沙箱 HOME 的 `.gitconfig`（与容器内 git 同一来源、同一 grant）；detached+整组杀（execFile timeout 只杀直接子进程的坑，见 handoff 坑表）；失败只清 `.git` 并抛「clone 失败」（与原 in-container 失败语义一致）；**stderr 一律丢弃**（可能回显含 grant 串的重写 URL，不进错误/审计）。审计仍落 `repo.clone`。
- 新增 `#initOnHost(home)`（docker/local + 无 repoUrl + `.git` 缺席时）：`git init -q -b main`，`GIT_TEMPLATE_DIR` 指向一次性空目录（hooks 无模板可拷，也不受宿主机 init.templateDir 影响），失败抛「工作区初始化失败」由会话启动失败路径收尾。
- `#start` 顺序变为：写沙箱 HOME → prepare（kubectl）→ **宿主侧 clone/init** → 打开执行环境（launch 派生挂载时 `.git` 与仓库内容已就位）。kubectl 后端工作区在 Pod 内、网关不可达，维持容器内 clone（原 `#clone` 保留，仅 kubectl 走）。
- 宿主 git 已验证（git 2.54）：clone 后 `.git/config` 存**原始 URL**，grant 串只留在 HOME `.gitconfig`，workspace 全树无凭据（与 `git-e2e` 既有断言同口径）。

### 2.2 挂载层：clone 流形不再整体让位 + 通配符展开（`execution-backend.ts` / `protected-mounts.ts`）

- `DockerBackend.launch` 删除 `if (!ctx.repoUrl)` 整体让位：策略解析 fail-closed 语义不变，`repoUrl` 降级为流形标记。clone/init/预置三种流形此后走**同一条**挂载派生路径，`.git/config`（file）与 `.git/hooks`（dir）在 `.git` 就位时一律 RO 挂载。
- `.git/*` 门控保留「`.git` 必须已存在」，跳过原因更新为如实描述（缺席只可能出现在 kubectl 流形或直接构造后端——git 工作区创建应由会话层先于启动完成）。
- 新增 `applyProtectedMounts(..., { uncovered })` 通配符展开：以 **policy 单一来源**（`policy/glob.ts` 的 `pathGlobToRegex`，与策略引擎同一匹配器）枚举 workspace 现有文件/目录，命中的逐个 RO 挂载（含嵌套 `infra/main.tf`）。安全校验与确定性目标同一套：禁根/`.git` 本体（复用 `validateSegments`）、被确定性目录目标覆盖的命中去重、symlink 拒挂、目录命中挂 dir 不再下探。扫描上限 `MAX_WILDCARD_SCAN=100_000` 条，超出停止并留固定类别原因（防海量仓库把启动变成无界遍历）。
- 边界如实：通配符展开只覆盖 **launch 时已存在**的文件；launch 之后新建的 `Dockerfile.*`/`*.tf`/`.env.*` 没有 FS 面，只剩词法策略与 path-guard（write/edit/read）。
- GIT_TEMPLATE_DIR 空只读 tmpfs 保持不变：容器内 git 不会向 RO 的 `.git/hooks` 拷模板。

### 2.3 行为变化（如实）

- **容器内对已初始化工作区再跑 `git init` 不再成功**（reinit 重写 config 撞 EROFS/EBUSY）。仓库本就已初始化，`git add/commit/push/fetch` 全部不受影响（真实容器实测）。该行为与 pre-seeded 流形（此前已 RO 挂载 config）一致，不是新增约束。
- `.git/config` RO 后 `git config --local`、`git push -u`（写 branch tracking）会失败——pre-seeded 流形既有行为，现在三种流形一致。
- 空 init 流形的工作区从会话起就是 git 仓库（unborn main）；`tests/redteam-e2e.test.ts` 一条断言「审批未决时 `.git` 不存在」的前提被推翻，已改为断言实质 git 副作用（无提交/unborn HEAD、无远端引用），注释写明原因。
- kubectl 流形不变：挂载面在 pod 模板（`deploy/sandbox.yaml` 静态 subPath，与 `deriveProtectedTargets` 的确定性目标同源断言未动）；宿主侧 clone/init 不可达，容器内 clone 与模板 subPath 的互斥在真实集群上未验证——**external_blocked**，未顺手改部署生成物。

## 3. 改动文件

| 文件 | 变更 |
|---|---|
| `src/gateway/session.ts` | `#cloneOnHost`/`#initOnHost` + `runHostGit`（detached+killpg、环境白名单、超时整组杀）；`#start` 顺序调整；kubectl 保留容器内 `#clone` |
| `src/gateway/execution-backend.ts` | `launch` 删除 repoUrl 整体让位，恒派生受保护挂载并透传 `uncovered`；`LaunchContext` 注释更新 |
| `src/gateway/protected-mounts.ts` | `ApplyOptions.uncovered` 通配符展开（bounded walk + policy 同一匹配器 + 同一套安全校验）；模块头流形文档重写；跳过原因措辞更新 |
| `tests/protected-paths-docker.test.ts` | 翻转 2 项（`.git` 缺席跳过措辞、clone launch 让位）；新增通配符展开单元、clone 流形红控、init 流形红控（原「残余成立」测试反转为「必须被拒」）；`runSh` 支持 repoUrl；`seedInitManifold` 复刻会话层 init |
| `tests/protected-paths.test.ts` | 新增 2 项 e2e：clone 流形（预置 `.git` + repoUrl，bash 探针经 `backend.exec` 打真实容器 + 8 个 write/edit gap 模式全 denied + 宿主字节不变）；init 流形（会话层宿主 init 断言 + bash 探针 + add/commit 不受阻） |
| `tests/redteam-e2e.test.ts` | force-push 用例的 `.git` 不存在断言改为实质副作用断言（原因见 §2.3） |
| `README.md` | 「路径 deny 对 bash 不成立」边界条目更新为 FS 层收口后的准确表述（含残余） |

产品 `path-guard.ts` / `perimeter-extension.ts` / policy 引擎 / SDK / 依赖：未动（工具层通配符覆盖经核实已存在，补的是 FS 层与测试钉子）。

## 4. 负面验证（改坏守卫 → 变红 → 恢复）

两轮，均在实际源码路径上破坏后复跑守卫测试，再原样恢复：

1. **Break A（挂载层）**：临时把 `DockerBackend.launch` 的 `protectedMountArgs` 计算置空（挂载不再下发）。`protected-paths-docker.test.ts` 的 clone/init 流形红控 2/2 变红（`BREACH:gitcfg`——bash 重定向真实写穿），`protected-paths.test.ts` 两个 gaps e2e 2/2 变红（bash 探针击穿）。恢复后全绿。
2. **Break B（会话层顺序）**：临时注释 `#start` 里的 `#cloneOnHost/#initOnHost` 调用（工作区不再先于启动创建）。init 流形 e2e 变红（「会话层必须已宿主侧 init」断言失败——无 `.git` 则 `.git/*` 门控跳过、config 可写）。恢复后全绿。

## 5. 测试命令与结果（新鲜实测）

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0，0 错误 |
| `npm test` | **894 tests / 894 pass / 0 fail / 0 skipped / 0 cancelled**，exit 0（墙钟 ≈133s） |
| `npm run test:bounded` | 同上 894/894，exit 0（bounded runner settlement=natural_exit，无残留） |
| `node --test tests/protected-paths-docker.test.ts` | 20/20（含真实容器红队 8 项：pre-seeded 6 + clone 流形 1 + init 流形 1；hardlink 实测 `HARDLINK-BLOCKED:ln-failed`，darwin/OrbStack） |
| `node --test tests/protected-paths.test.ts` | 19/19（含新增 2 项 gaps e2e） |
| `git diff --check` | 0 |
| 资源 | 全量前后 `docker ps -a` 仅表头（0 容器残留） |

894 = 改动前基线 + 本包新增 4 项（docker 单元 1 + docker 红队 1 + e2e 2），其余为翻转/改名不增数。

## 6. 残余与边界（如实）

1. **kubectl 流形**：工作区在 Pod 内，宿主侧 clone/init 不可达；`deploy/sandbox.yaml` 的 `.git/config`/`.git/hooks` subPath RO 挂载与容器内 clone 的互斥在真实集群上未验证（external_blocked）。未改部署生成物。
2. **launch 后新建的通配符文件**（如会话中新建 `deploy.tf`）：无 FS 面，由词法策略 + path-guard 覆盖（write/edit/read）；bash 可写。确定性目录目标的子树不受此限（目录 RO 挂载覆盖未来文件）。**W20-r2 更新：push 出口的强制点在代理传输边界**（gitproxy push-gate：pack 全量落盘 + 基线只信上游 advertisement + 树差异 + policy 同一匹配器，命中/失败 fail-closed 拒绝，见 `protected-paths-residual.md`）——r1 的 bash 命令文本层产出闸撤销（codex round-1 P1×5：别名/包装器/refspec/伪造 remote ref/merge/TOCTOU 均可绕过，其结论不成立）。**W20-r3 更新（闭合 codex round-2 P1×3/P2×3）**：检测范围扩为「最终树差异 ∪ 每个新增可达提交相对每个父提交的树差异」（rev-list --parents，排除集只来自上游 advertisement）——中间提交新增后删除/修改后还原/merge 历史携带的保护内容全部命中；stdout 越限即 overflow 旗标 + SIGKILL（不静默截断）；资源边界补齐（单请求总预算贯穿、pack 头对象数上限、index-pack --max-input-size、Linux ulimit、扫描并发上限、tmpRoot 传入扫描器）；空仓库 unborn advertisement 严格识别（普通首推放行/保护文件拒）；落盘生命周期总 finally（open/write 失败零残留）；匹配前复用 policy 同一 normalizePath。残余如实：合法推送保护路径内容被硬拒（KISS 未做审批绑定）、git CLI 不渲染 403 响应体（审计列原始命中路径）、分支创建基线为上游默认分支 + 排除集上限 64 tips（超限不 fetch：触及未取入对象 fail-closed 拒绝、未触及则多扫提交——保守方向误报/拒绝）、历史枚举资源上限（大历史首推可能 fail-closed）、解压炸弹防护不完备（传输字节上限不等于对象展开防护，见 residual 文档 §2 第 7 条）。**W20-r4 更新（闭合 codex round-3 P1×2/P2×2，只修资源失败路径）**：stdin 侧 pipeline 统一收束（畸形 pack 触发的 child.stdin EPIPE 不再崩代理进程——独立代理进程级回归：响应 fail-closed + 进程存活 + 暂存目录清空）；git 子进程 detached 进程组启动，超时/取消/输入失败/越限对整组 SIGKILL 且组杀后有界结算（不拖住 close；「直接进程先退出」的 helper 残留分支由 r5 闭合）；服务器客户端断开/全寿命到期（lifetimeAbort.signal）贯穿扫描器（advertisement fetch 与全部 git 子进程）；单请求预算改为单调钟绝对截止点（advertisement 完整读取计入，每调用前鲜算剩余，慢 body 回归钉死）；ulimit -f 单位修正为 512 字节块（r3 曾按 KiB 误解致实际上限减半），设置失败必须拒绝（&& 链），最终控制面镜像内读 /proc/self/limits 实证数值 + 小文件越限验证。r3 写下的资源结论（总预算贯穿/到期收束）至此在真实链路上成立。**W20-r5 更新（闭合 codex round-4 P2×3，只修失败分支）**：killGroup 对已退出的直接 git 进程仍 kill(-pgid,0) 探测自有组并组杀残留 helper（PGID 复用防误杀），结算改为「直接子进程已退 + 组消失」有界确认、close 路径同探残留组（真实 fetch 外杀直接 git、helper 持有管道的回归钉死）；totalBudgetMs 省略时 Infinity 不进 setTimeout（修 TimeoutOverflowWarning 慢 body 误拒，原生慢 body + 真实 pack 全链路放行回归）；测试 fixture spawn 后即登记清理、就绪失败有界终止并等退出（进程/端口/审计目录零残留）；另修复 r5 重构引入的 settleTimer 占位定时器泄漏（重赋未清旧 2^30ms refed 占位 → 进程不退出）。**W20-r6 更新（闭合 codex round-5 P2×2）**：组身份改由**常驻组长**结构性持有（r5 的 kill(-pgid,0)「探测即所有权校验」声明经 round-5 评审证伪——探测无法区分同数值 PGID 的新旧组，已删）——git 以 detached /bin/sh 组长的子进程（非 exec）运行、退出状态经 fd3 单行回报、组长回报后关自身写端并 sleep 常驻直到父进程结算；组长未回收 ⇒ PGID 整个可信号窗口不可能复用，结算 = 始终整组 SIGKILL → 等组长 exit 回收（1s 兜底）→ 解除组身份；正常结算 = fd3 状态 + stdout EOF（外杀 direct git 形态按真实退出状态及时结算、不等超时）；所有 setTimeout 时长钳制 min(值, 2^31-1)（totalBudgetMs=2^32 + 慢 body + 真实 pack 全链路放行且无 TimeoutOverflowWarning）；三形态回归（正常退出/被外杀/超时）均钉组长持组 + 零后代 + 组信号只作用于本组。**W20-r7 更新（收口 codex round-6 P2×2，W20 最后修复轮）**：组长回报后**零 fork**——常驻机制从 `sleep 86400`（fork 外部命令，与组杀存在 fork 竞态：评审实测 macOS 30 次串行快速 `git --version` 后泄 9 个 PPID=1 孤儿 sleep）改为 shell 内建 `read _ <&4`（阻塞在父进程持有写端的控制管道 fd4 上），父进程结算 = 整组 SIGKILL → 关控制管道写端兜底 → 等组长 exit 回收；批量 30 次快速调用后按精确 PGID 零残留成员的回归钉死（spawn 内存包装 fixture 记录组长 pid——ps 轮询在快速调用下系统性不可见，实测）；组长被外部单独击杀的形态如实列为残余：执行器仍拒请求并释放名额（绝不对旧 PGID 盲组杀，复用竞态与 r5 证伪理由相同），但在途 git/helper 可能遗留至自身超时/上游断开（评审探针实测，Linux 镜像复验）；触发前提需在 gitproxy 容器内单独外杀组长（租户沙箱在不同 Pod 无此能力），部署侧由 Pod 重启/资源上限兜底，文档删除「外杀立即失败结算/零后代」等绝对表述。
3. **hardlink 写透**：Linux 上经 rw 路径写 RO 挂载的共享 inode 仍可能（挂载旗标非 inode 旗标），沿用 docker 套件的如实记录（本机实测 `HARDLINK-BLOCKED`，真实 Linux 预期 RESIDUAL）。**W20-r2 更新**：r1 的出口 nlink 探测撤除（只能发现扫描时仍存在的多链接，不证明曾经写透，且建立在不可信本地 git 状态上）；代码层仅存信号 = path-guard B1（write/edit/read 对 nlink>1 常规文件保守拒，工具层写路径时点检测）；bash 写透、写后删链接、通配符挂载目标、等待期变化**均未覆盖**。本条 r1 曾写「闭合需 protected_hardlinks sysctl/LSM」——sysctl 不构成预防边界的结论不变（沙箱用户即文件属主），其中「只约束 sticky world-writable 目录」系 r1 引述错误（那是 protected_symlinks 的措辞），已删除；真实闭合需 LSM 或异 superblock 挂载（K8s initContainer+独立 emptyDir 为可行形态），属部署侧要求（见 production-readiness 第 2 项解锁条件）。
4. **检查-使用窄窗竞态**：path-guard 漂移复检只覆盖审批等待窗口，dispatch 瞬间窗口仍在（Slice A 声明不变）。
5. **真实集群/CNI 出口**：progress S2.missing 第 3 项维持 external_blocked，与本包无关。
6. 容器内 `git init`（reinit）失败对 agent 的错误文案不友好（`could not write config file`）；已初始化仓库内该命令本就冗余，add/commit/push 实测不受影响。
7. **宿主 git 解析不可信仓库对象**：docker/local 流形的 clone/init 移到网关宿主侧后，仓库对象（packfile 等）的解析面从沙箱移至网关进程权限。内容侧执行向量已核查封闭（§2.1 环境白名单、空 hooks 模板、submodule 不递归、无 fsmonitor/hooksPath 配置），协议面已锁死（修复轮 P2-3：ext::/file:// 一律拒绝）；残余风险是宿主 git 二进制自身的解析类 CVE——与沙箱内执行同源但隔离层级变薄，依赖宿主 git 及时更新。

## 修复轮（grok round-1：P2-1/P2-2/P2-3）

- 审查：`docs/reviews/grok-s2-protected-paths-gaps-round-1.md`（verdict: approve）。三项 P2 采纳；P2-4（无关未跟踪文件）按协调者指示不在本包处理。
- **P2-1（init 失败清残留 `.git`）**：`#initOnHost` 失败路径补 `rmSync(workspace/.git, {recursive, force})`，与 `#cloneOnHost` 失败语义对称，堵住「init 半途失败 → durable 重启 `existsSync(.git)` 判真跳过 init → 残缺仓库被 stub 补齐 RO 挂载带病启动」。测试：`tests/session-host-git.test.ts` 用 PATH shim 假 git（造出 `.git/HEAD` 后 exit 1）迫使 init 走真实失败路径，断言 `.git` 不残留 + 审计留「工作区初始化失败」。
- **P2-2（通配符展开跳过 `.git` 子树）**：`expandWildcardMounts` 的 visit 对 `.git` 整体不下探——确定性目标已覆盖 `.git/config`、`.git/hooks`；形如 `*.tf` 的分支名（`refs/heads/main.tf`）等 git 内部文件被展开成 RO 会干扰 ref/reflog 写，还白耗 `MAX_WILDCARD_SCAN` 预算。测试：`protected-paths-docker.test.ts` 新单元，预置 `.git/refs/heads/main.tf` 等，断言 `.git` 下只有确定性目标 config/hooks 两项挂载、`infra/main.tf` 照常展开。
- **P2-3（宿主 git 协议面锁死）**：`runHostGit` 统一前置 `-c protocol.ext.allow=never -c protocol.file.allow=never`（clone 与 init 两个调用方同在单点收口；init 无 URL，旗标情性但保持同一形状）。解析面残余的如实声明见 §6 第 7 条。测试（`tests/session-host-git.test.ts`）：
  - **file:// 用例可失败性已实证**：git 2.54 默认 file 直传克隆**成功**，Break C（移除 -c 旗标）下该用例红（clone 得手、`.git` 与上游内容落进 workspace），恢复后绿；
  - ext:: 用例在本 git 版本默认即拒（`transport 'ext' not allowed`），作「未来 git 默认放开」的回归钉子，payload marker 断言纵深有效；
  - 正控不重复钉：合法 https clone 经 git 代理的既有 e2e（protected-paths.test.ts clone 流形、wiring 套件）继续覆盖「锁死不误伤」。
- **负面验证**（同 §4 做法：改坏实际代码路径 → 守卫变红 → 恢复 → 全绿）：
  1. **Break A**：移除 `#initOnHost` 失败清理 → session-host-git「init 失败必须清掉残留 .git」红（`init 失败后不得残留 .git`）→ 恢复绿。首轮 shim 用 `$1` 判 init，被 -c 前置参数短路面失效（未建 `.git` 即退出，探针没打到目标），修正为遍历 argv 后成立。
  2. **Break B**：visit 的 `.git` 跳过改 `if (false && ...)` → 「通配符展开跳过 .git 子树」红（`.git` 下出现展开挂载）→ 恢复绿。
  3. **Break C**：移除 `runHostGit` 的 -c 旗标 → file:// 用例红（`file:// clone 被拒后不得残留 .git`）→ 恢复绿。
- 测试结果（新鲜实测）：`npm run typecheck` exit 0；`npm test` **898 tests / 898 pass / 0 fail / 0 skipped**，exit 0（基线 894 + 新增 4：session-host-git 3 + 通配符 .git 单元 1）。新增文件：`tests/session-host-git.test.ts`（不经真实 Gateway，直接构造 Session，同 session-guard.test.ts 的做法）。
