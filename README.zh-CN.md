# TNA — 把活交给编码 agent，只在该你决定的时候叫你

[English](README.md) · [使用与部署](docs/tna/README.md) · [HTTP 接口](docs/tna/http-api.md) · [更新日志](CHANGELOG.md)

用你电脑上已经登录好的 Claude Code、Codex、OpenCode（以及任何支持 ACP 的 agent）干活。你说要什么，确认一张写明「怎样算做完」的契约，然后去忙别的。它们在各自的工作区里并行推进；系统亲自跑你的测试，再让**另一个模型**复核；最后你在一屏里看证据、接受或打回。

```bash
npx tna-cli
```

在一个 git 仓库的目录里运行：自动找到装好的 agent、认出测试命令、打开浏览器。不需要 API key，不需要 Docker，不上传任何东西。习惯用终端的话，[所有功能都有命令](#只用命令行)。需要 Node.js 22.19+ 和 git。

![审阅一个改动：结论、风险、证据在同一屏](docs/images/review-zh.webp)

## 它和「给 agent 套个聊天界面」有什么不同

[T3 Code](https://github.com/pingdotgg/t3code) 这类工具把终端里的 agent 会话搬进了更好用的界面：你仍然是一条一条地跟线程。TNA 换掉的是单位：**从会话换成任务**。

| | 会话界面（T3 Code 等） | TNA |
|---|---|---|
| 你管理的是 | 一堆对话线程 | 一个收件箱：只有要你决定、要你审的 |
| 怎样算做完 | agent 说做完了 | 事先写好的验收标准；机器能查的由系统运行，不信 agent 的说法 |
| 谁来查 | 你读 diff | 系统跑检查 → 另一个模型独立复核 → 按风险分级，只把该看的给你看 |
| 权限 | 各 agent 自己的设置 | 一份策略管所有 agent：每次工具调用先裁决、留哈希链审计；敏感改动停下来等你批 |
| 背景知识 | 每个会话重新解释 | 分层记忆：每次运行用了哪些、为什么用都列得出来，一次点击就能纠正，下次不再犯 |
| 跨仓库的需求 | 自己开几个线程自己对 | 一个需求拆成多个仓库的子任务，按依赖并行，聚合成一次审阅 |
| 换 agent | 新开会话 | 同一个任务中途换人，契约、进度、打回意见都带过去 |
| 自动化 | 主要靠界面 | 每个功能都有命令，带 `--json` 输出；另有 HTTP 与 MCP |
| 隔离 | 自己准备容器或远程机器 | `tna sandbox on`：每个 agent 一个 Docker Sandboxes 微型虚拟机，契约、策略、审计留在外面 |
| 越用越省事 | — | 你反复接受的同类改动会变成「可以自动验收」的提议，由你授权，随时收回 |
| 部署 | 个人电脑 | 个人电脑，或私有部署给整个团队：单点登录、多租户、审计导出 |

如果你想要的是边聊边写、盯着 agent 每一步，会话界面更合适；T3 Code 有原生桌面与手机应用，TNA 是网页（可装成应用）。TNA 适合手上同时有很多件事、瓶颈在「交代清楚」和「验收」的人。

## 一个任务怎么走

1. **交办。** 写一句话，或者让带标签的 GitHub / Linear issue、失败的流水线、线上告警自己建任务。
2. **确认契约。** 目标、验收标准、约束、预算、自主程度、由哪个 agent 做。30 秒看完，改哪条点哪条。
3. **去忙别的。** 只有真正要你选的才会打断你，每个问题都带选项、后果和推荐；每人每天有打断上限，超出的并进摘要。
4. **一屏审阅。** 逐条验收结论、改动前后截图、独立验证结论、风险理由，没验证到的部分写在明处。低风险的可以批量接受。
5. **交付。** 推出一个分支，或在 GitHub 上开 PR、看 CI；上线永远要人确认两次。

## 只用命令行

装好就有 `tna` 命令：

```bash
npm install -g tna-cli
```

一个任务从头到尾是这样，TNA 没在运行时会自动在后台启动：

```bash
tna delegate "给登录接口加上限流"
```

```bash
tna confirm 3f9a21c0 && tna wait 3f9a21c0
```

```bash
tna review 3f9a21c0 && tna diff 3f9a21c0
```

```bash
tna accept 3f9a21c0
```

每条接口都有对应的命令，漏一条测试就不过。脚本里加 `--json`，全部命令看 `tna help`；`tna login https://tna.example.com` 连团队的服务端。验收仍然要真的看：`tna accept` 会逐块带你看完必看的内容，脚本里则要逐个点名。

## 安全

- agent 只在自己的独立检出里改动，你的工作目录不受影响；你接受之前不推任何东西。
- 每次工具调用先过策略：读凭据文件、改 CI 配置、推送、危险命令要么拒绝，要么停下来等人。规则在 [`config/policy.yaml`](config/policy.yaml)。
- 全部调用记进哈希链审计，改动或缺行都能查出来。
- 不可逆的动作永远要人确认，任何自动验收都覆盖不到。
- **要知道的边界：** 本机模式下 agent 以你的身份运行，策略是裁决层，不是沙箱；命令黑名单可以被刻意绕过。不完全信任的代码，请开启下面的沙箱。

### 用 Docker Sandboxes 隔离

```bash
tna sandbox on
```

之后每个任务的 agent 都在自己的 [Docker Sandboxes](https://docs.docker.com/sandboxes) 微型虚拟机（`sbx` 命令）里运行；验收命令和预览另开沙箱，agent 改不了给它判分的环境。共享进去的只有这个任务的检出，任务账本、策略、审计和你的凭证都留在本机。需要 `sbx` 0.48 以上和一个免费的 Docker 账号，不需要 Docker Desktop。沙箱读不到本机的登录，要先用 `sbx secret set anthropic` 或 `sbx secret set openai --oauth` 交一次模型凭证。支持 macOS 14+（Apple 芯片）、Windows 11 和带 KVM 的 Linux。

缺省不开，是为了一条命令就能试用。这部分按 Docker 的文档实现，用模拟的 `sbx` 测过，还没有在真实的 `sbx` 上跑过。

## 支持的 agent

| agent | 接入方式 | 登录 |
|---|---|---|
| Claude Code | 官方命令行 + 工具调用前的钩子 | `claude` 里输入 `/login` |
| Codex | app-server 协议的逐项审批 | `codex login` |
| OpenCode | ACP | `opencode auth login` |
| Gemini CLI、Goose 与其他 ACP agent | ACP | 各自的登录方式 |

装了两个以上时，默认由另一个来复核。Claude Code、Codex、OpenCode 用真实程序跑通过「起草 → 执行 → 系统检查 → 独立复核 → 待审阅」；Gemini CLI 与 Goose 只按协议实现，没有实测。

```bash
npx tna-cli doctor --probe
```

检查每个 agent 是否能用，会真的各问一句话。

## 给团队用

一份配置文件加一个进程（SQLite，单机）。支持 OIDC 单点登录、多租户、访问令牌、MCP 接入、按已验收需求点计费、整租户导出与审计导出。见[部署说明](docs/tna/README.md#部署服务端)与[配置示例](config/tna.example.yaml)。

度量以「每小时人的注意力交付多少通过验收、14 天没出逃逸缺陷的需求」为准（VOAH），不数生成了多少行代码。

## 开发

```bash
npm ci && npm test
```

```bash
npm run tna:demo
```

演示用模拟模型跑一整个跨仓库需求，不需要网络和凭据。设计见 [technical-design.md](docs/tna/technical-design.md)；底层的 Perimeter 网关（可独立部署的沙箱化 agent 运行时）见 [gateway.md](docs/gateway.md)。

## 许可证

[Apache-2.0](LICENSE)
