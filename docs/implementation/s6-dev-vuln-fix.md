# S6 dev 依赖漏洞修复：fast-uri 3.1.5 → 3.1.9（s6-dev-vuln-fix）

- 日期：2026-10-23（本机时间）；执行者：Pi（W1 工作包 s6-dev-vuln-fix）
- 范围：清理全量依赖扫描中唯一 high 发现 `fast-uri@3.1.5`（dev `ajv@8.20.0` 传递，记账见 `docs/implementation/s6-local-delivery.md` §6.5）。不动生产依赖、不动四个 Pi 包版本、不改任何源码。

## 1. 改动清单

| 文件 | 改动 |
|---|---|
| `package.json` | 新增 `overrides: { "fast-uri": "^3.1.9" }`（+3 行，无其他改动） |
| `package-lock.json` | 仅 `node_modules/fast-uri` 三行：version 3.1.5→3.1.9、resolved、integrity。生产依赖版本零变化（新旧锁 prod 子集逐包比对为空 diff） |
| `docs/s6/evidence/sbom.cdx.json` | 重生成（126 组件，revision f2ef3da；fast-uri 组件 `pkg:npm/fast-uri@3.1.9`） |
| `docs/s6/evidence/npm-audit-all.json` | 重生成：全依赖 0 发现，exit 0（原 1 high，exit 1） |
| `docs/s6/evidence/npm-audit-prod.json` | 重生成：仅生产依赖 0 发现，exit 0 |
| `docs/s6/evidence/schema-validation.json` | 重生成：官方 CycloneDX 1.6 schema（CycloneDX/specification 1.6 分支 bom-1.6.schema.json + jsf/spdx 子 schema）valid=true，126 组件；口径同上一轮（ajv-formats 不支持 iri-reference/idn-email，注册 no-op stub，产物未用这两个 format） |
| `docs/s6/evidence/metadata.json` | 重生成：新 lockSha256、两份扫描 exit 0、remediation 字段、四产物哈希、limits 注明 vendor/镜像仍未覆盖与负面验证事实 |
| `docs/operations/s6-runbook.md` | §8 末两段：删除"已知未修发现/发布阻塞项"过时表述，改为已修复事实 + 负面验证 + 指向本文 |

## 2. 修复版本决策

- `npm view fast-uri versions`：3.x 最新 3.1.9；`npm audit` 六条 advisory 的修复 range 依次为 `<3.1.6`×4、`<3.1.7`、`<3.1.8`，3.1.9 全部覆盖。
- ajv@8.20.0 声明 `fast-uri: ^3.0.1`，3.1.9 在范围内，override 不与上游声明冲突。
- 选 `^3.1.9`（非精确钉死）：保留 3.x 内补丁升级空间；后续引入新 advisory 时 audit 仍可报出。
- 为什么用 overrides 而非升级 ajv：ajv 8.x 对 fast-uri 的依赖范围本身包含漏洞版本，升级 ajv 不改变传递版本；overrides 是 npm 官方机制，锁文件 delta 最小（3 行）。

## 3. 边界确认

- 四个 Pi 包（chord/pi-ai/pi-durable/pi-env，另 pi-telemetry）在锁中均为 1.1.0，未动。
- 生产依赖（dependencies 子集）新旧锁逐包版本比对：空 diff。
- vendor/ 目录与容器镜像仍不在 SBOM/audit 覆盖内（同前，external_blocked）。

## 4. 负面验证（守卫确认真咬人，均已恢复原状）

1. **审计管道能失败**：临时把 override 钉回精确 `"fast-uri": "3.1.5"`，`npm install --package-lock-only` 后复扫 `npm audit --package-lock-only --ignore-scripts --json` → **exit 1**、2 findings、range 3.0.0–3.1.7、severity high（`/tmp/audit-negative.json`）。随后恢复 `^3.1.9` 与修复后锁文件，复扫 exit 0、0 findings。证明修复是真实的，不是扫描口径变宽松。
2. **SBOM CLI 守卫**：临时把 `package-lock.json` 的 `lockfileVersion` 改为 1，`node scripts/s6-supply-chain.ts --out /tmp/sbom-negative.cdx.json` → **exit 1**、目标文件不存在、stderr 报 `lockfile_version_unsupported`（既有固定错误类别）。恢复锁文件后重跑正常。

## 5. 测试命令与结果

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `node --test tests/s6-supply-chain.test.ts` | 10 pass / 0 fail / 0 skip |
| `npm run test:bounded`（全量） | **890 pass / 0 fail / 0 skipped**，runner natural_exit code 0 |

## 6. 复扫证据（本机执行，注册表扫描口径）

```bash
npm audit --package-lock-only --ignore-scripts --json          # exit 0，0 findings（全依赖）
npm audit --package-lock-only --ignore-scripts --omit=dev --json # exit 0，0 findings（仅生产）
```

原样落盘 `docs/s6/evidence/`，meta（锁 sha256 `8e0a7d70…`、revision、命令原文、退出码、node v24.21.0 / npm 11.19.0、产物哈希）见 `docs/s6/evidence/metadata.json`。

## 7. 未解决风险

- vendor/ 与容器镜像供应链覆盖仍缺失（外部工具 + 镜像仓库配合，external_blocked）。
- schema 校验中 iri-reference/idn-email 两个 format 为 stub（ajv-formats 不支持）；产物未使用这两个 format，与上一轮口径一致。
- 本机 `npm install` 重写了锁文件（npm 11.19.0, lockfileVersion 3）；协调者提交前可复核锁 diff 仅 fast-uri 三行。
- `^3.1.9` 允许 3.x 内自动升补丁；若 fast-uri 再爆新 advisory，audit 会重新报出——这是期望行为，不是回归。
