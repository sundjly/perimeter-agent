# Review：s6-dev-vuln-fix round 1（reviewer：grok）

- 日期：2026-10-23；审查对象：工作区相对 HEAD（f2ef3da）的未提交 diff + 未跟踪文件。
- 审查方式：只读。仓库源码/测试零改动；唯一写入为本报告。负面验证在 /tmp 副本中独立复现，未触碰仓库文件。

## VERDICT: approve

## 简报达成核对（/tmp/pa-briefs/w1-s6-dev-vuln.md）

| 要求 | 结果 |
|---|---|
| 用 overrides 把 fast-uri 锁到已修复版本 | ✅ `package.json` 新增顶层 `"overrides": {"fast-uri": "^3.1.9"}`（+3 行，无其他改动）；3.1.9 经 `npm view` 确认存在 |
| 不改生产依赖与 Pi 包版本 | ✅ lock diff 仅 `node_modules/fast-uri` 三行（version/resolved/integrity）；`fast-uri` 锁内 `dev: true`；五个 Pi 包（chord/pi-ai/pi-durable/pi-env/pi-telemetry）均 1.1.0 未动 |
| 重生成 docs/s6/evidence/ 四产物，全量 0 high | ✅ sbom/npm-audit-all/npm-audit-prod/schema-validation/metadata 全部重生成；全量 0 findings（全级别 0，不止 0 high） |
| 相关测试与全量测试保持通过 | ✅ 见下"实测" |
| 实现记录 + progress 更新 | ✅ `docs/implementation/s6-dev-vuln-fix.md` 新增；`docs/implementation-progress.json` S6 evidence/nextTask 更新 |

## 独立验证（reviewer 实测，非转述）

1. **哈希链完整**：metadata.json 中 lockSha256、4 个 artifactHashes、2 个 sourceHashes 全部与实际文件 sha256 重算一致；`scripts/s6-supply-chain.ts` 哈希与 HEAD 相同（fd97aadc…），脚本未被改动。
2. **注册表扫描独立重跑**：`npm audit --package-lock-only --ignore-scripts --json` exit 0，输出与已提交 `npm-audit-all.json` **逐字节一致**；`--omit=dev` 变体 exit 0 且与前两者逐字节一致。两份 audit 文件字节相同是 npm 在 0 findings 时 lockfile-only 口径下的真实输出（metadata.dependencies 计数与范围无关），已复现，排除复制粘贴造假。
3. **修复真实性（负面验证独立复现）**：在 /tmp 副本（仓库文件零改动）把 override 钉回精确 `3.1.5` 并 `npm install --package-lock-only`，锁内出现 fast-uri@3.1.5；复扫 `npm audit` **exit 1、metadata 2 high**（vulnerabilities: ajv + fast-uri），fast-uri range **3.0.0–3.1.7**，via 共 6 条 advisory（4×`<3.1.6`、`<3.1.7`、`<3.1.8`）。与实现记录 §2/§4 及 metadata `allAdvisoryRangesFixedAt: "<3.1.8"` **逐项吻合**——3.1.9 覆盖全部修复线，且 ajv@8.20.0 声明 `^3.0.1`（3.1.9 在范围内，override 不与上游冲突；`npm ls fast-uri` 仅 ajv→fast-uri@3.1.9）。
4. **SBOM**：126 组件，fast-uri 组件为 `pkg:npm/fast-uri@3.1.9`，其 SHA-512 hex 与 lock integrity base64 解码结果一致；revision 为 f2ef3da（与当前 HEAD 一致）。schema-validation.json 内容语义不变（valid=true / 126），唯一 delta 是补了尾换行，与仓库序列化器"带尾换行"约定一致。
5. **实测**：`npm run typecheck` exit 0；`node --test tests/s6-supply-chain.test.ts` 10 pass / 0 fail / 0 skip；全量 `npm test` **890 pass / 0 fail / 0 skipped**，exit 0（约 132s 自然退出）。与实现记录 §5 和 progress 中"890 pass / 0 fail、typecheck 0"完全一致。
6. **实现记录事实性**：§1 改动清单、§2 决策依据、§4 两项负面验证、§5 测试数字、§7 未解决风险逐条核对均有证据支撑；progress 只写有证据的事实，无夸大。

## 问题列表（均 P2，不阻断）

### P2-1 docs/handoff.md:71 — 权威交接文档供应链行未同步，与证据矛盾

- 文件：`docs/handoff.md:71`（"运行时依赖与供应链"行）、`docs/handoff.md:314`（S6 上线门禁 P0 条目）。
- 问题：仍写"全量含 dev 传递依赖 `fast-uri@3.1.5` 1 项 high **待修**"及"修复全量依赖扫描中的 dev 传递高危漏洞"。本包已修复并重生成证据，权威状态文档与 `docs/s6/evidence/`、runbook、progress 自相矛盾。
- 失败场景：后续读者/协调者据 handoff.md 判定发布仍被该漏洞阻塞，重复立包或错误引用冲突证据。
- 建议修复：协调者提交本包时同步该行（现状改为 fast-uri 3.1.9 已修、剩余仅镜像/vendor SBOM；:314 条目标记 dev 漏洞项已完成）。简报未列 handoff.md，故不计入阻断。

### P2-2 仓库根未跟踪杂散文件 pi_durable_flutter_collaborative_architecture.md

- 文件：`pi_durable_flutter_collaborative_architecture.md`（1002 行，未跟踪）。
- 问题：与本工作包无关的架构草稿遗留在工作区根目录。简报明确审查范围含未跟踪文件。
- 失败场景：协调者以 `git add -A` 提交本包时把无关草稿一并带入。
- 建议修复：移出仓库或由所有者单独决定去留，勿随本包提交。

## 备注

- `docs/implementation/s6-local-delivery.md` §6.5 保留"漏洞未修＝发布阻塞"属于该包当时的历史记账，runbook 已明确指向其为"历史发现"，处理得当。
- F19 约束遵守情况：本次审查未修改、创建、删除任何源码/测试/证据文件；负面验证全部在 /tmp 副本完成。
