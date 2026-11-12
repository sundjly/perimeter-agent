VERDICT: changes_requested

评审范围：main @ faee0ff 上的 W20 未提交改动；只读评审，未修改源码或测试。以下探针均使用真实本地 Git / ExecutionEnv，未向远端推送。

## P1 问题

### 1. 推送识别可绕过，连四眼审批也不会触发

- 位置：`src/runtime/perimeter-extension.ts:138`（匹配器定义于第 90 行）。
- 失败场景：默认 policy 下，`git -C /workspace push origin main`、`git --no-pager push origin main`、`git -c alias.p=push p origin main`、`env -i PATH=/usr/bin:/bin git push origin main`、`sh -c 'git push origin main'` 均得到 `gate=false`、`decision=allow`；普通 `git push origin main` 才触发审批。尤其命令行 `-c alias.p=push` 无需改写只读配置文件，文档所说的配置 RO 并不能阻止这类别名。代理允许的合法 repo/ref 写操作仍可经这些写法送出保护文件。
- 建议：在实际出站传输边界强制校验，或限制推送只能通过受控、可解析且参数绑定的执行入口；不能将任意 bash 的前缀正则当作必经门。至少补齐全局参数、命令行别名、包装器和解释器的回归验证。仅把这些绕过写为既有盲区，不满足本包“受控出口前必然拦截或审批”的要求。

### 2. 不可信的本地 remote 引用可以抹掉全部 outgoing 变更

- 位置：`src/gateway/outgoing-gate.ts:133`、`:138`、`:149`。
- 失败场景：从 origin/main 基线提交 `deploy.tf` 后，扫描正常返回 `["deploy.tf"]`；随后只执行 `git update-ref refs/remotes/origin/main HEAD`，再次扫描即返回 `ok:true, wildcardHits:[], tamper:[]`，文件实际尚未推送。`.git/refs` 不在 config/hooks 只读保护内，默认词法策略也允许 update-ref。把任意 remote tip 当成对端已拥有对象的证据，同时会遗漏“另一个 remote 已有、当前 push 目标没有”的提交。
- 建议：基线必须来自受信任的目标远端状态并绑定具体目标，不能相信 agent 可写的 refs/remotes；无法确认时保守枚举，不返回干净结果。增加伪造 remote tip 及多 remote 的负控。

### 3. 只扫描 HEAD，遗漏合法 refspec 指定的实际推送对象

- 位置：`src/gateway/outgoing-gate.ts:129`、`:149`；`src/runtime/perimeter-extension.ts:145`。
- 失败场景：建立包含 `deploy.tf` 的 payload 分支，切回干净 main 后扫描返回零命中；`git push origin payload:refs/heads/main` 实际发送 payload，闸却只扫描 main。`--all`、`--tags`、显式提交 SHA、其他远端 URL 同样未绑定扫描范围。此时虽有泛化 push 审批，审批原因不会显示保护路径，未达到本包新增的可见性要求。
- 审批影响：现有上下文只绑定 HEAD 与工作树 dirtyHash（`src/gateway/session.ts:395`），等待期移动非 HEAD 的 payload 引用也不会让该快照失效；argsHash 绑定命令文本不等于绑定文本引用的对象。
- 建议：解析并冻结实际发送的所有源对象 OID、仓库位置和目标；按实际对象及目标基线枚举，并将这些事实绑定审批，执行前复核。不能解析的 push 形态应拒绝或走明确的未知范围审批，而不能宣称扫描干净。

### 4. Git 默认不列出合并提交差异，合并时新增保护文件可漏检

- 位置：`src/gateway/outgoing-gate.ts:149`。
- 失败场景：基线后 main、side 各提交普通文件，执行 `git merge --no-commit --no-ff side`，在合并结果中新增并提交 `merge.tf`。真实探针确认 HEAD tree 存在该文件，`scanOutgoing` 仍返回 `ok:true, wildcardHits:[], tamper:[]`。原因是 `git log --name-only` 默认不展示 merge commit 的路径差异；该文件不在任一普通父提交中，工作树也干净。
- 建议：显式包含合并提交相对父提交的差异，或用实际输出树与可信目标基线的差异补齐，并验证合并新增、修改、删除及重命名。不能只依赖默认 git log 路径输出。

### 5. 扫描结果没有绑定扫描时的上下文，扫描到快照之间的漂移不会失效

- 位置：`src/runtime/perimeter-extension.ts:145`、`:171`、`:189`。
- 失败场景：扫描结束后、第一次 getContext 之前，已有后台进程新增/提交保护文件；审批绑定的是变化后的 HEAD/dirtyHash，原因仍来自变化前的扫描。后续 decide / verifyApproved 比较的都是变化后的快照，因而不会发现这次漂移。扫描包含多次独立 exec，这个窗口也覆盖扫描内部读到不同版本的情形。这不是文档已经披露的最后 dispatch 瞬间窄窗。
- 建议：扫描前后获取并比较所需上下文，发生变化就重扫或拒绝；将成功扫描所对应的上下文与冻结的输出对象一并绑定审批。对硬链接状态还需执行前复检，因为现有 HEAD/dirtyHash 不包含 `.git/config` 等目标的完整性状态。补充扫描与首次快照之间发生漂移的确定性测试。

## P2 问题

### 6. nlink 检测只能发现仍存在的别名，不能证明“曾经写透”

- 位置：`src/gateway/outgoing-gate.ts:166`；`docs/implementation/protected-paths-residual.md` §2 的“曾经发生写透”声明。
- 失败场景：真实本地探针链接 `.git/config` → 经别名写入 → 删除别名；配置内容已改变，扫描仍返回 `ok:true, tamper:[]`。`nlink` 恢复为 1 不会恢复内容。新扫描也只包含确定性目标，未包括 launch 时展开挂载的通配符文件。
- 建议：至少把声明收窄为“发现扫描时仍存在的多链接”，明确写后删链接、通配符挂载目标和等待期变化均未覆盖；若要保证内容完整性，需要受信任的初始内容摘要或部署侧预防。该项单独可以作为披露充分后的非阻断残余，但不能保留当前历史篡改可检测的承诺。

## 已核验与限制

- `timeout 600 npm run typecheck`：通过。
- `timeout 600 node --test --test-timeout=60000 tests/output-gate.test.ts`：18/18 通过；现有测试没有覆盖上述漏检。未跑全量长测、未重建镜像、未运行集群演练。
- 真实短探针复现：命令识别绕过、伪造 remote 基线、非 HEAD 输出分支、merge-only 新文件、硬链接写后删除别名。未验证实际远端传输；输出范围漏检由本地 Git 对象与真实扫描器结果确认。TOCTOU 项为调用顺序与审批快照字段的代码证据。
- 供应链：以归档 JSON 和现有 allowlist 在 2026-11-12 离线重算门禁，PASS、失败数 0、豁免命中 4。run-metadata 与 Trivy Metadata.ImageID、本机 image inspect 一致：控制面 `42e4eac95643de5d39eb9fe8ec401ac4f11694f4e58371218768c231c9d0cbd8`，沙箱 `3970b179ecba534c2773e1f49e3faac0abfef4f89badf524c90a5c7a262158f3`。沙箱归档包清单及构建历史均对应 `git=2.54.1-r0`。此处核验的是归档与本机镜像的一致性，没有重新下载漏洞库或独立重扫。
- 2026-11-11 目录是按 UTC 日期生成的本轮产物；未修改旧的 2026-11-09 归档，文档也明确未绑定新一轮集群演练。未发现这部分的阻断问题。固定 apk 版本不等于固定仓库快照，不应据此承诺长期可重建性。
- 判决合并保持已有 deny；通配符使用 policy 同一匹配器。无 remote / 无 merge-base 时回退可见历史是保守方向，但浅克隆不能凭本地截断历史证明完整输出范围，仍需按实际目标对象处理。
- production-readiness 第 2 项、gaps、handoff、progress 的“push 出口面已闭合 / 必然列出路径”需要随 P1 修复，当前与事实不符。第 7 项的门禁 PASS 有本轮离线复算支持。sysctl 对属主不足以形成预防边界的结论可保留；文档另将 protected_hardlinks 限定为 sticky world-writable 目录不准确，这一限定应删除，参见 [Linux 内核官方说明](https://docs.kernel.org/admin-guide/sysctl/fs.html#protected-hardlinks)。
- 所有自建探针目录均由 finally 删除；专项测试遗留的本轮空 `og-c6-XJsI9o` 已删除，既存其他目录未动。测试与类型检查进程已退出；本轮未创建容器、监听端口，未遗留 `web/escaped-test-link.txt`。
