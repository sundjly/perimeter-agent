# W17：production-readiness-closeout（生产就绪收尾）

> 日期：2026-11-09 · 基点：main @ 2f65e74（W16 r5 评审 approve 后） · 性质：非阻断收尾包（文档口径、前端入口增量、生产清单），不改集群清单、不改协议/网关行为。

## 1. W16 r5 P2：意图写失败口径统一

docs/reviews/codex-sandbox-workspace-pvc-round-5.md P2：意图写失败的旧说明仍称「不删任何资源/资源未删」，而实际行为是「停执行并清理 Pod，工作区 PVC 保留，不摘表，保持终止闸」。统一口径落点：

- `docs/implementation/sandbox-workspace-pvc.md`：r2 段（§2 server.ts 行）、§3 r2 条②/④、§3 r3 条②（r4 收窄括注补记）、§5.8 已知限制——「不删任何资源」改为统一口径＋标注 r2 当时口径；「资源未删状态自洽」改为「工作区 PVC 与 durable 元数据仍在，状态自洽」；头部补 r5 行。
- `src/gateway/server.ts`：`#writeTerminationState` 注释（1263–1265）、`#handleSessionEndCommand` 注释②（1287–1291）、意图写失败审计文案（1319）——「资源未释放、未摘表」→「工作区 PVC 未释放、未摘表；已停执行并清理 Pod、关闭全部连接」。
- 测试断言无需同步：tests/session-end.test.ts 只钉「终止意图写入失败」类别与连接关闭原因串（r4 已收窄），未钉旧审计文案；单跑 49 pass / 0 fail。

## 2. 文档事实一致性

- `docs/handoff.md`「未完成与已知缺口」：S2 行补 dirty 快照（s2-approval-dirty-snapshot）与 clone/init/通配符挂载收口（s2-protected-paths-gaps）已交付，残余改为 launch 后新文件/硬链接/生产集群验证；「真实环境未跑过」行反映 W13–W16 本机集群实证，残余收窄为生产 CNI/存储/gVisor 与真实模型通道；供应链行补 W14 已交付（镜像/vendor SBOM＋门禁、allowlist expiry 2027-02-06、vendor 具名 partial）；W16 行压缩为要点（①命名与注解信任锚 ②复用判定 ③回收边界与终止语义 ④agent git ⑤web 入口）并更正「意图写失败不删任何资源」旧口径；解锁条件中「Web 前端无 session.end 入口」删除（本包交付）。
- `docs/handoff.md` §10.2：远程 FS 路径拦截、dirty 指纹、游标化重连（S5e）、待发队列（W9 pending-queue）四处标记已交付并附残余边界；fast-uri 与镜像/vendor SBOM 标记已交付（W14）。
- `README.md`：目录与约束段「真实集群未测」更正为「本机 OrbStack 集群已实测（W13/W15/W16），生产集群（生产 CNI/存储介质/gVisor）未测」；边界 1 的 kubectl 流形残余更正为「已在本机集群 EROFS 实测（W13/W16），生产集群未验证」；B1 强边界同口径。
- `docs/implementation-progress.json`（2 空格缩进＋末尾换行，未重排）：updatedAt、S2.nextTask（W13–W16 已提交 HEAD 2f65e74）、S3.items 增加 w17-web-session-end、S3.evidence 追加 W17 段、S3.nextTask（session.end 入口已交付）。
- `docs/README.md`：sandbox-workspace-pvc 条目改「W16 + r1–r4，r5 口径统一」；新增 production-readiness 索引。

## 3. Web 前端 session.end 入口（最小增量）

- `web/index.html`：协作面板新增 `#session-end` 按钮（默认 hidden，文案「结束会话」）。
- `web/labels.js`：新增 `sessionEndConfirm`（点名「停止执行并删除该会话的工作区 PVC，未推送改动不可恢复」）与 `sessionEnded`。
- `web/app.js`：入口 owner 专属（`canManage(state.role)` 同款判定＋有会话才显示，断连禁用；显隐只是 UX，服务端仍唯一裁决）；点击经 `window.confirm` 二次确认后发送协议面既有 `{ type: "session.end" }`（不进断线待发队列——不可逆操作不许离线重放）；`onclose` 凭本页终止动作识别 4003 关闭并渲染终止横幅（`node()` textContent，带服务端原因串——区分「会话已终止」与「终止意图未落盘、工作区 PVC 未释放」，后者非完成态如实透传）；非本页发起的 4003（撤权/共享撤销）保持既有「已断开」行为；释放失败走既有 `control:"error"` 帧渲染（服务端文案直接可见）。
- `web/sw.js`：外壳文件内容变化 → SHELL_CACHE 版本串按摘要重算 bump（`3a4adc820cbe`→`43c6e0cfa5da`）。
- 测试：新增 `tests/web-session-end.test.ts` 6 项接线守卫（沿用源码级断言风格）；负面验证：改坏 `session.end` 为 `abort` → 恰 1 红（「发送的必须是协议面既有 session.end 命令」）→ 手工逆替换，`cmp` 与改前逐字节一致。web 全家桶 10 个测试文件单跑 77 pass / 0 fail。

## 4. 生产落地清单

新增 `docs/operations/production-readiness.md`：12 项能力逐项给状态（done-local / external_blocked / accepted-limitation）、证据指针（实现记录/评审/归档/提交号）、解锁条件、责任方（客户平台团队/安全团队/IdP 管理员/模型供应商与财务/本项目）；覆盖身份与 CSRF、四眼审批与保护路径、沙箱隔离（gVisor/RuntimeClass）、网络出口、工作区 PVC 与快照、网关状态备份恢复、供应链（豁免到期日 2027-02-06）、模型计费对账、DLP 误报率、24h soak、S7 扩展、Node/依赖基线。事实只取自仓库现有记录；`docs/README.md` 已加索引。

## 5. 验收

- `npm run typecheck` exit 0。
- 改动测试单跑（timeout 300 ＋ `--test-timeout=60000`）：session-end＋sandbox-workspace-pvc＋web-session-end 49 pass / 0 fail；web 十文件 77 pass / 0 fail。
- `npm test` 全量：**1149 pass / 0 fail / 0 skip**（W16 基线 1143＋本包新增 6），约 133s；跑后确认无遗留文件（`web/escaped-test-link.txt`、`.tmp-*` 均不存在）。
- 镜像内容波及说明：本轮改动含 `src/gateway/server.ts`（注释/审计文案）与 `web/*`（静态外壳），均在控制面 Dockerfile COPY 范围——提交后下次构建的镜像内容身份必然变化。按包纪律复跑：`docker build` 最终镜像 **ImageID `sha256:8c478060401eaf0c2f64785b9f233ab87ee66f3ca26ce018d16f44a243e566bc`**（sandbox 未变 `sha256:548c1d21…`）→ `scripts/container-smoke.sh` **SMOKE-PASS** exit 0 → `scripts/image-supply-chain.sh` 门禁 **PASS（失败数 0，豁免命中 4**，与 r4 同批）**，产物同日覆盖 `docs/supply-chain/2026-11-09/`，run-metadata `imageIdentities.control-plane` 绑定新 ImageID（digest=local-build，push 后按 deployment.md §2 记录 registry digest）。W16 演练与扫描绑定见 `2f65e74:docs/supply-chain/2026-11-09/`；当前目录为 W17 新构建扫描，未跑集群演练。
- 集群清单零改动（deploy/*.yaml 未动）、镜像未 push、未跑集群演练 → 不跑 e2e；门禁扫描的是当前源码一次性构建的同一镜像，最终身份已绑定，无「扫描对象≠交付镜像」缺口。
- 未提交、未 push；未触碰根目录 `pi_durable_flutter_collaborative_architecture.md`。


## 6. 修复轮 r1（codex-production-readiness-closeout-round-1 全部修复）

- **P2 前端终止误报（web/app.js）**：onclose 重写为「已请求终止」≠「终止完成」——等待标记 `endingSession` 只对紧随其后的 4003 结果关闭有效（任何关闭一律清标记）；结果类别取 server.ts 既有 4003 原因串稳定前缀，不改服务端行为：失败 =「会话终止未完成…」（`SESSION_END_FAILED_PREFIX`，原因串原样展示——PVC 保留、非完成态）；成功 =「会话已终止…」（`SESSION_END_OK_PREFIX`，横幅只显示 `labels.sessionEnded`，不再拼接原因串）；其余 4003（撤权/共享撤销）与其余关闭码保持既有「已断开」语义；`control:"error"` 分支（如释放失败回执）同样清等待标记，其后无关 4003 不误报。服务端行为零改动。
- **测试改行为级（tests/web-session-end.test.ts 全部重写）**：全局模拟 DOM/WebSocket/fetch/定时器后按唯一查询串动态 import 真实 `web/app.js`（旁路 ESM 缓存，风格同 web-pwa-sw.test.ts），13 例覆盖：owner/非 owner 显隐（owner→editor→viewer 降级）、取消/确认（confirm 语核对、恰好发送 `{"type":"session.end"}`、发送 ≠ 完成不提前横幅）、断连直调 onclick 不发送不入队、成功 4003 关闭（横幅恰为「会话已终止」、不再重连）、意图写失败 4003（原因串逐字符原样、绝不冠成功语）、释放失败错误帧（服务端文案可见 + 清等待标记 + 其后撤权 4003 不误报）、释放失败后可重发（再次请求成功关闭仍显完成）、撤权 4003（未请求/已请求两形态均不误报）、恶意原因串 textContent 纯文本渲染（零元素产生）。锁定错误实现的正则断言全部删除；index.html/labels 两条源码守卫保留。**负面验证**：手工恢复旧判定（4003+endingSession 即横幅）→ 恰 3 红（意图写失败/撤权误报/恶意原因串）→ 手工改回，`cmp` 与改前逐字节一致（改坏/改回均未用 git checkout/restore/stash）。
- **文档事实口径**：`docs/operations/production-readiness.md`（#7 供应链行）、`docs/implementation/sandbox-workspace-pvc.md`（§4 全量验收 r4 条）、本记录 §5 镜像条补记「W16 演练与扫描绑定见 `2f65e74:docs/supply-chain/2026-11-09/`；当前目录为 W17 新构建扫描，未跑集群演练」；`docs/handoff.md` 供应链行「CRITICAL 0」限定为 npm 工具链，并列控制面 CRITICAL 1（CVE-2023-45853 豁免）与有效豁免命中 4；`src/gateway/server.ts:2695/:2822` 两处「资源未动」旧注释统一为「已停执行并清理 Pod，工作区 PVC 保留、不摘表、保持终止闸」（仅注释）。
- **web/sw.js**：app.js 内容变化 → SHELL_CACHE 版本串按摘要重算 bump（`43c6e0cfa5da`→`70b76f2c17eb`，web-pwa-policy 摘要绑定测试通过）。
- **验收**：`npm run typecheck` exit 0；改动测试单跑（timeout 300 + `--test-timeout=60000`）：session-end＋sandbox-workspace-pvc＋web-session-end＋web 三件套 **84 pass / 0 fail**；`npm test` 全量 **1156 pass / 0 fail / 0 skip**（r0 基线 1149 + 本轮净增 7），约 134s，跑后无遗留文件（`web/escaped-test-link.txt`、`.tmp-*` 均不存在）。web/ 在控制面镜像 COPY 范围 → 一次性重建：`docker build` ImageID **sha256:9e8c175c97c917301c8a710fb51218ea32e04aca65ed79da8eae0e791c107328**（sandbox 未变 sha256:548c1d21…）→ `scripts/container-smoke.sh` **SMOKE-PASS** exit 0 → `scripts/image-supply-chain.sh` 门禁 **PASS（失败数 0，豁免命中 4**：CVE-2023-45853/CVE-2026-56851/CVE-2026-78661/CVE-2026-78669，expiry 2027-02-06 与 r0 同批）**，产物同日覆盖 `docs/supply-chain/2026-11-09/`，run-metadata 与 trivy Metadata.ImageID 均绑定新 ImageID（digest=local-build，push 后按 deployment.md §2 记录 registry digest）。集群清单零改动、镜像未 push、未跑集群演练 → 不跑 e2e；门禁扫描对象即本轮最终构建，无「扫描 ≠ 交付」身份缺口。
WORK-PACKAGE-DONE production-readiness-closeout-r1

## 7. 修复轮 r2（codex-production-readiness-closeout-round-2 P2 全部修复）

- **P2 成功判定前缀匹配误报（web/app.js）**：终止完成判定由前缀匹配收窄为精确匹配——`SESSION_END_OK_PREFIX` 更名 `SESSION_END_OK_REASON`，仅 `reasonText === "会话已终止"`（server.ts :1344/:1374 成功收尾唯一原因）显示完成横幅；终止闸拒绝串「会话已终止（终止中/已终止），拒绝命令（固定类别）」（server.ts attach 分派闸，释放窗口内发非 end 命令即命中）以成功原因开头但未确认释放，不再误报完成，保持既有「已断开」语义；失败判定「会话终止未完成…」仍按前缀（server.ts 两处失败串同前缀不同后缀）。服务端行为零改动。
- **测试（tests/web-session-end.test.ts）**：新增「已发 end + 终止闸拒绝关闭 → 不出现完成横幅」真实前端行为用例（全局模拟 + 动态 import 真实 app.js，复现 server.ts 终止闸实际原因串），断言零横幅、保持「已断开」、不再重连；文件头行为底线注释同步 r2 口径；既有 13 例（成功/意图写失败/释放失败帧与重试/撤权/恶意串等）全部保留。**负面验证**：手工把精确匹配改回前缀匹配 → 恰新用例 1 红（13 pass / 1 fail）→ 手工改回，sha256 与改前逐字节一致（未用 git checkout/restore/stash）。
- **web/sw.js**：app.js 内容变化 → SHELL_CACHE 版本串按摘要重算 bump（`70b76f2c17eb`→`04f89e5fc1c0`，web-pwa-policy 摘要绑定测试通过）。
- **验收**：`npm run typecheck` exit 0；改动测试单跑（timeout 300 + `--test-timeout=60000`）：web-session-end **14 pass / 0 fail**，web-pwa-policy＋web-pwa-sw＋web-session-end **38 pass / 0 fail**；`npm test` 全量 **1157 pass / 0 fail / 0 skip**（r1 基线 1156 + 本轮净增 1），约 134s，跑后无遗留文件（`web/escaped-test-link.txt`、`.tmp-*` 均不存在）。web/ 在控制面镜像 COPY 范围 → 一次性重建：`docker build` ImageID **sha256:afe1dfa08aac3286fb19107f8dd8ba0591f3634a706dfe60c116015134a49f01**（sandbox 未变 sha256:548c1d21…）→ `scripts/container-smoke.sh` **SMOKE-PASS** exit 0 → `scripts/image-supply-chain.sh` 门禁 **PASS（失败数 0，豁免命中 4）**，产物同日覆盖 `docs/supply-chain/2026-11-09/`，run-metadata `imageIdentities` 与 trivy `Metadata.ImageID` 均绑定新 ImageID（digest=local-build，push 后按 deployment.md §2 记录 registry digest）。集群清单零改动、镜像未 push、未跑集群演练 → 不跑 e2e；门禁扫描对象即本轮最终构建，无「扫描 ≠ 交付」身份缺口。

WORK-PACKAGE-DONE production-readiness-closeout-r2
