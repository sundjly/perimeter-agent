# image-supply-chain 第二轮审查（codex）

VERDICT: approve

范围：当前工作区相对 HEAD 的 W14 改动（含未跟踪文件），依据 `/tmp/pa-briefs/w14-all.md`、`common.md`、首轮报告及 `docs/handoff.md`。未发现阻断缺陷或既有授权、出口、审批边界被放宽；余下两项为非阻断文档事实偏差。

## 问题列表

### R1 · P2 · 测试净增数量算术错误

- 文件:行：`docs/implementation/image-supply-chain.md:79`；同类表述：`docs/implementation-progress.json:151`。
- 问题：记录写“1076 + 净增 24”，但 gate 新增 12、vendor-sbom 新增 8，合计应为 20；1076 + 20 = 1096。本轮实跑亦为 1096 pass。
- 失败场景：按 progress/实现记录核对验收增量时，会误以为存在 4 项未运行或丢失的测试。实际测试总数正确，不影响门禁行为。
- 建议修复：两处统一改成“净增 20（gate +12、vendor-sbom +8）”，保留 1096 pass 的实际结果。

### R2 · P2 · RepoDigest 描述沿用了旧镜像状态

- 文件:行：`docs/implementation/image-supply-chain.md:30`。
- 问题：称控制面 RepoDigests 带 W13 的 localhost registry 遗留，并“如实记录于 run-metadata.json”；当前新产物却记录 `digest=local-build（无 registry digest…）`，Trivy Metadata 也没有 RepoDigests。
- 失败场景：运维依该段查找本轮 registry digest 时找不到所述证据，混淆旧镜像和本轮重建镜像的身份。本轮 image id 能正确关联扫描产物，不影响扫描结论。
- 建议修复：按本轮产物写“无 registry digest，以完整 image id 关联”；旧状态如需保留，应明确标为历史记录。

## 首轮六项复核

1. **报告校验**：SchemaVersion=2、非空 ArtifactName、ArtifactType 与显式 image/fs 类型匹配；非法 Severity/FixedVersion 拒绝。`{}`、误传 SBOM/DB metadata、类型不匹配等负控直接断言退出码或错误类别，能够失败。允许 `cyclonedx` 合理：入库 vendor 漏洞报告确为 Trivy 的该类型信封，并有 Node.js Packages；不是把 CycloneDX SBOM 本身作为漏洞报告放行。filesystem 无 Results 的兼容分支保留。
2. **npm 真修复**：两 Dockerfile 均在最终文件系统删除 npm/npx/corepack/yarn 路径；控制面构建期仍先完成 npm ci 和 pi-env 补丁核验，运行入口及审计 CLI 走 node。当前两份 syft SBOM 未检出 npm/corepack/yarn 组件，18 条 npm 豁免已移除。k8s-local-e2e 的 node 调用参数同步正确；文档明确仅做 bash -n、未重跑集群，没有把 W13 的集群结果归给新入口。
3. **新镜像身份与运行证据**：本轮只读 docker inspect 确认 `perimeter-sandbox:build` 与 `perimeter-sandbox:test` 均为 `sha256:548c1d216851c76ad1ecf086f124153ca3c56e848896cbdd10ba58e5f701b991`，与 Trivy Metadata.ImageID、run-metadata 和实现记录一致。控制面同样一致：`sha256:aba3b1fea821a4054321b0b6e241b2c39387b723a7cb6867e119645fbb1d4ced`。实现记录已明确 sandbox 的非 root、只读根、drop ALL、no-new-privileges、tmpfs 运行条件及 pi-env/工具/git 验证结果；本轮全量测试中的 Docker 集成路径使用上述 test 标签。独立运行验证和控制面 smoke 的历史结果属于实现者记录，本轮未重跑。
4. **vendor**：生成器核对 manifest 声明的 dist/original 文件及唯一 patch 的 SHA-256。本轮独立重算 4 个 dist、4 个 original 和 1 个 patch，均与 manifest 匹配；入库组件 SBOM 含正确的 scoped npm purl、源版本/哈希属性及 4 个 file 组件，Trivy 识别 1 个包、0 漏洞。篡改文件和 patch 的进程级负控断言非零退出，具有实际失败能力。实现记录、runbook、progress 均明确注册表匹配与本地补丁/编译产物/二进制的覆盖差异，保留具名 partial 与后续复核任务。
5. **日期**：月份、月末及闰年判定正确；非法月份、2027-02-30、2027-02-29、1900-02-29 拒绝，2028-02-29、2000-02-29 接受；过期条目即使未命中漏洞仍使门禁失败。
6. **Dockerfile 注释**：sandbox 的 Alpine 3.24.4 与本轮 Trivy Metadata.OS 一致。

## 其余检查与验证边界

- 工具镜像均按完整 sha256 锁定；扫描容器只读挂载 docker-save tar/vendor 输入，无 docker.sock、privileged 或新增生产授权/出口配置。10 份产物共 2,776,014 字节，最大单文件 1,324,931 字节，均符合单文件 2MB 入库规则。
- 剩余 3 条 allowlist 有完整 id/target/reason/expiry，当前均未过期；与扫描中的全部阻断发现精确对应：kubectl 内 x/net、x/text 两项可修 HIGH，及 zlib1g 一项 CRITICAL/will_not_fix。另有 34 项 HIGH 无修复版本，按既定规则只报告。剩余条目给出具名限制、处置路径与到期日；未发现继续豁免已移除 npm 的情况。本轮未联网独立复核“所有已发布 kubectl 均无修复”或 Debian 官方裁定，不能将这些实现者提供的外部依据表述为本轮独立证实。
- 生产签名（cosign/KMS）及仓库准入仍为 external_blocked；未冒充生产放行。
- 本轮 `npm run typecheck`：exit 0。
- 本轮 `node --test --test-timeout=60000 tests/image-supply-chain-gate.test.ts tests/vendor-sbom.test.ts tests/deploy-manifests.test.ts`：83 pass / 0 fail / 0 skipped，exit 0。
- 本轮 `npm test`：1096 pass / 0 fail / 0 skipped，exit 0，约 133 秒。
- 遵守只读审查：仅写本报告，未修改源码或测试，未重新执行改坏验证；实现记录 V1–V7 的历史运行结果未独立复现。未运行会覆盖扫描产物的 image-supply-chain.sh，也未运行 container-smoke.sh、镜像重建或集群演练。
- 根目录未跟踪的 `pi_durable_flutter_collaborative_architecture.md` 不属于本包交付，未归因、未修改。
