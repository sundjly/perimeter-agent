# image-supply-chain 第一轮审查（codex）

VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 W14 改动，含未跟踪的脚本、测试、allowlist、实现记录及扫描产物；依据 `/tmp/pa-briefs/w14-all.md`、`common.md` 与仓库约束。仅写本报告，未修改源码、测试或扫描产物。以下失败场景除注明测试结果外，均为静态路径分析，未执行改坏验证。

## 问题列表

### R1 · P1 · 无效扫描报告可以被当作零漏洞放行

- 文件:行：`scripts/image-supply-chain-gate.ts:138`（相关：128、177）。
- 问题：只要 JSON 顶层是对象且缺少 Results 就返回空 findings，未验证 SchemaVersion、扫描器/目标身份或报告类型。因此 `{}`、DB metadata 或 SBOM 等误传对象都会通过。合法 filesystem 零发现可以省略 Results，但不能据此接受所有对象。此外 Severity 缺失/类型错误会降为 UNKNOWN，HIGH 的 FixedVersion 非字符串会降为无修复，损坏字段同样可能导致放行。
- 失败场景：空 allowlist，`--target sandbox=<内容为 {} 的文件>`：JSON.parse 成功，extractFindings 返回空，evaluateGate 得到 PASS；这不是有效扫描证据。当前“报告形状不符”测试没有覆盖此对象形状。
- 建议修复：校验受支持的 Trivy 报告信封与目标类型；仅对有效 filesystem 报告允许省略 Results。区分合法 UNKNOWN/省略 FixedVersion 与非法字段类型，非法输入非零退出。补 `{}`、误传 SBOM、非法 Severity/FixedVersion 的 CLI 负控，并保留真实 vendor 零发现报告的兼容用例。

### R2 · P1 · 18 条 npm 豁免未达到“尝试最小修复”的要求，且理由与既有运维入口矛盾

- 文件:行：`deploy/vuln-allowlist.yaml:8`；`docs/implementation/image-supply-chain.md:50`。
- 问题：以 `npm@latest` 浮动不可复现为由直接豁免，没有记录移除最终镜像 npm 或固定版本升级的尝试。两镜像保留了有修复版本的 HIGH；“不执行 npm”仅说明默认服务启动方式，不能证明沙箱内工具不能调用 npm。控制面的理由还与 `deploy/control-plane.Dockerfile` 和 `docs/operations/deployment.md:147` 明确保留、实测 Pod 内 `npm run audit:verify` 的事实矛盾。
- 失败场景：最终镜像仍含受影响 npm 依赖，门禁因 18 个 id+target 条目整体通过；运维执行审计 npm 入口或沙箱工具调用 npm 时，所谓“仅构建期”的前提不成立。这里不据此断言具体 CVE 已可利用，但豁免依据不足。
- 建议修复：裁定应优先在最终镜像移除不需要的 npm 工具链，特别是 sandbox；控制面审计入口可改为直接 `node scripts/audit-verify.ts` 并同步文档/验证，或记录确有必要保留 npm 的证据并尝试固定版本修复。重建、重扫，删除已消除条目；只对剩余且有充分依据的风险保留到期豁免。不能以唯一候选是 npm@latest 为前提认定不可修。

### R3 · P1 · 已升级 sandbox 的运行兼容性没有对应镜像证据

- 文件:行：`docs/implementation/image-supply-chain.md:47`（相关：73；`deploy/sandbox.Dockerfile:8`）。
- 问题：记录的 smoke 命令只运行 `perimeter-control-plane:smoke`。`scripts/container-smoke.sh:27` 后续所有容器使用同一控制面 IMAGE，没有启动本次升级的 `perimeter-sandbox:build`。其通过不能证明新 Alpine 上 pi-env 二进制、git、非 root/只读根约束正常；“部署面无回归”和 progress“本地闭环”超过该证据范围。
- 失败场景：新 sandbox 的 pi-env 存在动态链接、运行库或权限兼容问题，控制面 15 步 smoke 仍全部通过。现有 Docker 测试主要使用 `perimeter-sandbox:test`，交付记录未证明该标签与新 build 的 image id 相同。
- 建议修复：保留控制面 smoke 结果，但补对实际扫描 image id `sha256:2f5d405512f0…` 的 sandbox 运行验证：在部署等价限制下验证 pi-env 启动/工具执行、git 与工作区权限；需要时以新镜像运行既有 Docker 集成测试，记录完整 id、命令及结果。同步收窄实现记录/progress 的结论。

### R4 · P1 · vendor 没有获得组件覆盖，却已从待办移除并宣称闭环

- 文件:行：`scripts/image-supply-chain.sh:89`；`docs/operations/s6-runbook.md:99`；`docs/implementation-progress.json:155`。
- 问题：入库 vendor SBOM 只有目录 metadata，没有 components；Trivy 报告只有扫描信封，没有 Results。实现记录第 29 行诚实说明零包证据，这一点正确，但 runbook 宣称覆盖、progress 删除补 vendor 扫描的待办并称本地闭环，与实际证据不一致。运行了目录扫描命令，不代表已识别该目录供应链。
- 失败场景：当前 `vendor/pi-env/manifest.json` 已提供 targetPackage、targetVersion、源版本及产物哈希，但扫描器未识别这些信息；vendor 内容发生变化时仍可产生同样的零组件、PASS，无法提供该 vendored 组件的漏洞匹配证据。
- 建议修复：利用现有 manifest 补可核对的 vendor 组件身份、版本、补丁/哈希清单，并把可识别组件交给支持的扫描输入；明确注册表漏洞匹配与本地补丁差异的边界。无法覆盖的部分应继续列为具名 partial/未解决风险，恢复后续任务，不得仅以零发现宣称 vendor 已闭环。

### R5 · P2 · 到期日只校验外形，非法日历日期仍可豁免

- 文件:行：`scripts/image-supply-chain-gate.ts:119`。
- 问题：正则接受 `2026-99-99`、`2027-02-30` 等不存在的日期，随后直接字典序判断有效性。
- 失败场景：当前 UTC 日期 2026-11-06，匹配漏洞的条目填写 `expiry: 2026-99-99`，会通过解析并获得豁免，而非按非法清单失败。现有测试只拒绝斜杠格式，未覆盖日历合法性。
- 建议修复：验证年月日及闰年，拒绝不存在的日期；补非法月份、月底越界、闰年正反例。这项是清单校验缺陷，不是格式偏好。

### R6 · P2 · Dockerfile 的 Alpine 版本说明与扫描证据不一致

- 文件:行：`deploy/sandbox.Dockerfile:3`（同类：7）。
- 问题：注释称 Alpine 3.23；实际入库 `vuln-sandbox.trivy.json` 的 Metadata.OS.Name 为 `3.24.4`，实现记录也写 3.24.4。
- 失败场景：运维按注释复核升级来源/修复基线时得到两套版本口径，违反简报要求同步基础镜像注释与文档。
- 建议修复：按实际镜像证据统一为 3.24.4，保留 digest 来源与重扫要求。此文档问题单独不阻断批准。

## 验证与其余评审重点

- 本轮实跑 `npm run typecheck`：exit 0。
- 本轮实跑 `node --test --test-timeout=60000 tests/image-supply-chain-gate.test.ts`：27 pass / 0 fail / 0 skipped，exit 0。
- 本轮实跑 `npm test`：1076 pass / 0 fail / 0 skipped，exit 0，约 133 秒。全绿不覆盖上述输入与镜像身份缺口。
- 现有核心断言可失败：CRITICAL、可修 HIGH、target 不匹配及 CLI exit 1 都直接断言行为；过期条目在无漏洞场景仍失败也有断言。实现记录 V1/V2 描述与这些断言的静态影响吻合，但本轮遵守只读要求，未重新改坏源码；历史改坏运行结果仅作为实现者记录，未独立复现。
- 工具引用均固定 `@sha256`；扫描镜像采用 docker save tar，只读挂载，没有 docker.sock、privileged 或新增生产授权/出口规则。未发现既有运行时授权边界被直接放宽；主要安全问题是供应链门禁及豁免证据不足。
- 21 条 allowlist 均具备四个必填字段，当前日期未过期；18 条 npm 条目见 R2。其余 kubectl 2 条和 zlib 1 条有具名理由与到期日；本轮未联网独立核实“所有已发布 kubectl 均无修复”或 Debian 不受影响裁定，不将这些外部事实写为已独立证实。
- 实际 9 份扫描产物合计 **3,866,831 字节**，最大单文件 **1,656,634 字节**，均未超过简报的单文件 2MB 阈值。按当前规则保留完整证据合理，不因总大小阻断；不是逐文件超阈值。
- 生产签名（cosign/KMS）和镜像仓库准入仍明确标为 external_blocked，口径正确。DB metadata 已记录 Version/UpdatedAt/DownloadedAt。扫描前旧 sandbox 发现数字和扫描/容器 smoke 历史退出码未由本轮重跑验证；本轮未运行会覆盖扫描产物的脚本。
- 根目录未跟踪的 `pi_durable_flutter_collaborative_architecture.md` 与本包交付无关，未归因给本包，也未修改；提交时应保持范围清晰。
