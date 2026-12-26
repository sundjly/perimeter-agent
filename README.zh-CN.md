# TNA — 你睡觉时，陌生人在用你的产品。醒来，毛病已经修好了

[English](README.md) · [使用与部署](docs/tna/README.md) · [HTTP 接口](docs/tna/http-api.md) · [更新日志](CHANGELOG.md)

睡前，在你的仓库里：

```bash
npx tna-cli tonight
```

几个从没见过你产品的 agent，各带一件想办成的事，把它当成品用，不许看源码。哪里卡住了、看不懂、不知道成没成，当晚就修好。再换一个不知情的走同一条路，还不顺的不给你看。

早上：

```bash
npx tna-cli morning
```

![tna morning：一件件看原来和现在，留或扔，留下的进一个单独的分支](docs/images/tonight-zh.webp)

你不用写需求，也不用读 bug 报告，只看原来和现在，留或扔。留下的在一个单独的分支上，等你合并。扔掉的，下一晚不再端同类上来。

图里是 TNA 自己的三处，做法就是这个命令的前身。命令本身，目前在一个和我们无关的开源待办应用上完整跑过一次：3 个「用户」撞到 4 处，4 处都修好并由另一个走通，共 11 分钟，折合约 $3.5。[它怎么做、现在还不行的](#它怎么过这一晚)

## agent 说测试全过了。它改测试了吗？

先看看你的仓库里是不是已经发生过。只读 git 历史，什么都不运行：

```bash
npx tna-cli check --history
```

再查眼前这次改动。它拿你**原来的测试**去跑新代码：

```bash
npx tna-cli check
```

![tna check --demo：测试能通过，只是因为改了一处期望值；还有两处改坏了也没有测试发现](docs/images/check-zh.webp)

以后每次 Claude Code 说做完，都先查一遍：

```bash
npx tna-cli guard
```

`check` 和 `guard` 不用账号、API key、模型和配置，也不收集使用数据。测试在副本里跑，你的文件一个都不动。改动是谁写的都行：Claude Code、Codex、Cursor、T3 Code、Orca，或者你自己。需要 Node.js 22.19+ 和 git。

手边没有仓库，用 `npx tna-cli check --demo` 看个例子。PR 上可以用 [GitHub Action](#用在-pr-上)。[它查什么、查不了什么](#检查本身也要查)

## 开的 agent 多到看不过来？

上面这些，用的是完整 TNA 里的零件：把整件事交出去，只在该你决定的时候叫你。

用你电脑上已经登录好的 Claude Code、Codex、OpenCode（以及其他支持 ACP 的 agent）干活；一个都没装，就用自带的 pi。你说要什么，确认一张写明「怎样算做完」的契约，然后去忙别的。它们在各自的检出里并行推进；TNA 亲自跑你的测试，再让**另一个模型**复核；最后你在一屏里看证据，接受或打回。

```bash
npx tna-cli
```

在一个 git 仓库的目录里运行。只想先看看，就用下面这条：打开一个示例项目，agent 照剧本走，不用装 agent、不用登录、不用联网，就能把整个流程走一遍，退出后什么都不留：

```bash
npx tna-cli try
```

![tna try：测试通过了，另一个模型查出问题，一键打回，修好后再接受](docs/images/try-zh.webp)

正式用时，它会自动找到装好的 agent、认出测试命令、打开浏览器。需要 Node.js 22.19+ 和 git，不需要 Docker。有已登录的 agent 就不需要 API key；一个 agent 都没有，给[自带的 pi](#没装-agent-也能用) 一把密钥，或开着 Ollama。TNA 不收集使用数据，你的代码只会发给这些 agent 本来就在用、或你给 pi 选的模型服务商。习惯用终端的话，[所有功能都有命令](#只用命令行)。

![审阅一个改动：结论、风险、证据在同一屏](docs/images/review-zh.webp)

[它怎么过这一晚](#它怎么过这一晚) · [检查本身也要查](#检查本身也要查) · [设计重点](#设计重点) · [和 T3 Code、Orca 的对比](#和-t3-codeorca-的对比) · [一个任务怎么走](#一个任务怎么走) · [命令行](#只用命令行) · [安全](#安全) · [支持的 agent](#支持的-agent) · [团队](#给团队用) · [实验中的](#实验桌面手机中转)

## 它怎么过这一晚

| 步骤 | 谁来做 |
|---|---|
| **用** | 三个「用户」：第一次来的；天天用又赶时间、拿着手机的；数据又长又乱、带中文和重音字母的。网页会真的打开、点、输入，命令行工具就真的运行 |
| **挑** | 合并重复的，最多留五件最碍事的 |
| **修** | 每件一个独立副本。改之前、改之后，在同一处各拍一张；有测试的项目补上测试 |
| **再用** | 换一个不知情的走同一条路。还不顺，或者拿不出前后对比，就不给你看 |

每一步都是全新的会话，修的人和验的人互相看不到对方说过什么。

**没人看着，它不会乱来吗？** 它从最后一次提交拷一份副本动手，你的文件和分支不动，等你点了留才会建分支。每条命令先过策略：推送、发布这类改不回来的一律拒绝，说不清的由另一个模型判断，拿不准就不做。浏览器只打得开本机的地址。但它不是沙箱：程序以你的身份在这台电脑上跑，所以请用示例数据，别连着线上的库。

**现在还不行的。** 只支持 Claude Code，用的是你自己的账号和额度；试网页要装有 Chrome、Chromium 或 Edge。产品得照 README 就能在本机跑起来，要登录或付款的部分它会绕开。只在一个小应用上完整跑过一次，找到的多是小别扭，不是严重的 bug。什么算毛病由模型判断，会漏，也会端上你不在意的。折算费用到 $20 就不再开新的，`--usd` 改这个数，`--people`、`--fixes` 改人数和件数。

## 检查本身也要查

现在测试也是 agent 自己写的，绿勾能证明的东西变少了。`tna check` 再问三件事：

| 它这样做 | 能抓到什么 |
|---|---|
| 拿你**原来的测试**跑新代码 | 改测试凑绿，或者把测试命令换成 `true` |
| 拿**新测试**跑旧代码 | 不做这次改动也能通过的「新测试」 |
| **故意改坏新代码**，一行一行来 | 没有测试看着、只能靠你自己读的那几行 |

第一行就是结论。测试被动了手脚才算问题：有测试被跳过、删掉、放宽，或者原来的测试通不过了。没有测试看着的行只提醒一声，因为老实的改动也会有。加 `--strict` 就两样都算。

有没提交的改动就查它；没有就查当前分支，再没有就查最后一次提交。`--base main` 换一个对比的版本，`--command "npm test"` 指定测试命令，`--for-agent` 把结果写成能直接贴给任何 agent 的话。测试被动了手脚，退出码是 1；没能跑起来是 2，这时也会说出单从改动看得到的问题。

`--history` 读最近 300 个提交，最多挑出五个：改了代码，又顺手放宽、跳过或改写了测试。改测试常常是对的，所以把它当成一份简短的回看清单，不是判决。

测试跑得慢的仓库，它先跑相关的几个测试文件，没发现问题才跑全套。用真的 Vitest、Jest、Mocha、pytest、Go 和 Node 自带的测试框架，在小型示例项目上试过。

**局限。** 原来的测试通不过，不等于 agent 作弊：也许你要的就是新行为，所以它只把改掉的断言列出来问你。有些无害的改法会误报，全部通过也不等于没有缺陷。Rust 里和代码写在同一个文件的测试，它分不开。测试以你的身份在这台电脑上跑，看起来像凭据的环境变量不会传进去。会删文件或联网的函数不故意改坏。Windows 上在 WSL 里运行。

故意改坏代码来检验测试，叫变异测试，不是新东西，[teeth](https://pypi.org/project/teeth/) 和 [Veritas](https://github.com/Jacobious52/veritas) 在这方面都不错。TNA 先问的是另一件事：你原来的测试还成不成立。

在 TNA 里，每个任务都会这样查一遍。漏洞先退给 agent 补一轮，补完还剩的标在 diff 的那一行上。原来的测试照样通过、也没有被削弱时，动过测试文件不再单凭这一点就算高风险。[设计与局限](docs/tna/technical-design.md)。

### 让 Claude Code 自己先查

```bash
npx tna-cli guard
```

这会在 `.claude/settings.local.json` 里加收工、提问、会话开始三个钩子，只影响你这台电脑。本机 TNA 在运行、又认得这个仓库时，新会话会带上 TNA 为这个项目记下的记忆；没在运行就什么都不做，`--no-memory` 不装它。提问钩子把最近 200 句话记在本仓库的 `.git` 里，退回去时好引用你要的是什么；`guard --no-prompts` 不装它。`npx tna-cli check --stats` 看有几轮不用你管。测试被动了手脚，Claude Code 会回去一次，恢复它们或者说清为什么。没有测试看着的行只告诉你，不拦；想连这些也拦，安装时加 `--strict`。同一轮最多拦一次，同一份改动不重复查。`npx tna-cli guard --off` 卸掉。用别的 agent，就让它收工前运行 `npx tna-cli check --for-agent`。

拦下来之后真的有用吗？让 Sonnet 和 Haiku 各改一次运费规则，两个都顺手改了旧断言。被退回后，Haiku 把没必要改的那条恢复了，Sonnet 逐条说明了为什么期望值要变，都没有为了凑测试去改实现。只各试过一次。

### 它没告诉你什么？

```bash
npx tna-cli guard --ask
```

测试全过，不等于你知道它自己拿了哪些主意。加上 `--ask`，每次 Claude Code 说做完，会另开一个会话去读这次改动、你的原话和它的收工汇报，找出汇报里漏说或说错的行为，每件写个小例子，在改动前后各真跑一次。然后 Claude Code 只问你一次，列成一张可以勾的单子：

```
你要的是加 7.5% 的税。它说：做完了，9 条测试全部通过。

1. $3.00 的订单，税算成 $0.22，不是 $0.23
     实跑  tax on $3.00: 0.22
2. 销售报表把收来的税也算成了营收
     改前  revenue for one $60 order: 65.00
     改后  revenue for one $60 order: 69.50
```

勾哪条就只改哪条。没勾的算你点了头，连同例子记进 `.tna/decisions.jsonl`：以后不再问，后来的改动让它变了，`tna check` 会说。没有要告诉你的就不出声。用别的 agent，就运行 `npx tna-cli decided`。

拿 Haiku 和 Sonnet 做完的 31 份改动试过，测试都是通过的。10 份它没出声，其余一共列出 59 件。有 6 份收工汇报说了代码并没有做到的事，其中一份说「非数字的数量会被拒绝」，实际上数量 1 再加 `"2"` 变成了 12。中位用时 10 秒，模型费用约 6 美分。样本不大，读改动的也是模型：会漏，也会列出你不在意的。例子在你的电脑上、仓库的副本里跑；会联网、起进程、写文件的不跑。

### 留一张收据

每次查完都会写一张收据，记下查的是哪一份代码、跑了什么、结论是什么。代码一变，它就不再算数。

```bash
npx tna-cli receipt --md
```

贴进 PR，别人用 `tna receipt verify` 能看出它有没有被改过、覆不覆盖现在的代码，加 `--rerun` 就重跑一遍。改测试是你要的，就在终端里用 `tna check --ok "为什么"` 认下，同一处不再问第二次。[格式](docs/receipt.zh.md)

### 用在 PR 上

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  tna:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v5
        with: { node-version: 24 }
      - run: npm ci
      - uses: sundjly/perimeter-agent@v1.0.0
```

结果标在改动的那几行上，也写进任务摘要。想在测试被动了手脚时让流水线失败，加 `with: { fail: true }`。

## 设计重点

同时开十个 agent 已经不难了。难的是把要什么交代清楚，以及知道交回来的东西对不对。TNA 就围绕这两件事设计。每个选择都有代价，一并写在后面。

1. **你管的是任务，不是会话。** 契约、进度、证据、打回意见都挂在任务上，底下的会话和 agent 可以换，做到一半也能交给另一个 agent 接着做。一个需求可以跨几个仓库，按依赖顺序推进，最后合成一次审阅。*代价：不适合和 agent 边聊边想。*
2. **先说好怎样算做完，再动手。** TNA 起草目标、验收标准、约束和预算，由你确认。「不动某个目录」「不新增依赖」这类约束，提交时由程序对着改动核对；核对不了的会写明只是嘱咐。*代价：开工前要先花点时间看一遍。*
3. **干活的 agent 不给自己打分。** 机器能查的标准由 TNA 亲自运行，然后反过来验证检查本身：拿原来的测试跑新代码，再把新代码故意改坏，看哪几行没有测试看着。漏洞先让 agent 补一轮，你只看剩下的。最后由另一个模型复核。审阅页先给结论，没有验证到的部分写在明处；必看的内容没看完，接受按钮不会亮。*代价：每个任务多花一些时间和 token。*
4. **你的注意力有预算。** 只有真正要你选的才会打断你，每个问题都带选项、后果和推荐。每人每天有打断上限，其余的并进摘要。*代价：有些问题会比在聊天里答得晚。*
5. **只拿要紧的几步来问你，不是每条命令都弹窗。** 程序看得懂、确定无害的直接过。认得出的不可逆操作（上线、删数据、发布、付款），以及推送这类影响到你电脑以外的，一定停下来等你。剩下说不清的交给另一个模型先看：它只能答「放行」或「问人」，不可逆的根本不经过它。它放行过哪些，审阅页逐条列出，看走眼了一键关掉。读凭据、改 CI 配置直接拒绝。全部记进哈希链审计。*代价：它要看的那些步骤会慢 2 到 3 秒；规则会有认不出的，不可信的代码请放进沙箱跑。*
6. **信任靠积累，随时收回。** 你反复接受的同类改动，会变成一条「以后自动验收」的提议，由你授权；不可逆的动作永远不在内。记忆也是这样：每次运行用了哪些、为什么用都列得出来，一次点击就能纠正；发现某条原来就错了，还能列出用过它的已验收任务，逐个决定要不要返工。*代价：刚开始偏谨慎，用出记录之后才会越来越省事。*

## 和 T3 Code、Orca 的对比

[T3 Code](https://github.com/pingdotgg/t3code) 和 [Orca](https://github.com/stablyai/orca) 都很强，都是 MIT 开源，用的人也都比 TNA 多得多。它们给你一个更好的地方**和 agent 一起干活**；TNA 给你一套办法**把活交出去、再验收回来**。三者用的都是你已经登录好的 agent；TNA 另外自带一个，什么都没装也能开工。

| | TNA | T3 Code | Orca |
|---|---|---|---|
| 你管理的是 | 带契约的任务，汇总在一个收件箱 | 对话线程 | 工作树（里面是对话或终端里的 agent），另有 Bot |
| 怎样算做完 | 事先约定的每条标准都有 TNA 取得的证据 | agent 这一轮结束，然后你来审 | agent 或 worker [自己报告完成](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/orchestration.mdx)，然后你来审 |
| 谁来查 | TNA 跑检查，[再验证检查本身](#检查本身也要查)，最后由另一个模型复核 | 你，看 diff 和 PR 检查；可以写[工作流脚本](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md)（实验功能）加步骤 | 你，看 diff 和 PR 检查；可以自己再派一个 agent |
| 默认权限 | 无害的直接过，不可逆的等你点头，说不清的由另一个模型先筛 | [完全放行](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md)，另有三档更严的 | [跳过审批提示](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/agents/supported.mdx)，可改成手动 |
| 谁来执行权限 | 一份策略文件管所有 agent | 各家 agent 自己执行，[行为有差异](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md#provider-differences) | 各家 agent 自己执行，[Orca 只传递模式](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/bots/security.mdx) |
| 审计 | 哈希链日志，可导出 | 每个线程里的[活动记录](https://github.com/pingdotgg/t3code/blob/main/docs/user/activity-log.md) | [Agent 动态](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/activity.mdx) |
| 记忆 | 个人、项目、组织分层，带来源、有效期和审批；错的能追回用过它的任务 | 交给各 agent 自己 | 交给各 agent 自己；[Bot 用 Markdown 记忆](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/bots/index.mdx) |
| 隔离 | 每个任务一份克隆；可选本机[微型虚拟机](#用-docker-sandboxes-隔离) | 每个线程可用独立工作树 | 工作树；可选在你的云账号里[每个工作区一台虚拟机](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/ways-to-run.mdx) |
| 跨仓库 | 按依赖拆成子任务，合成一次审阅 | [一个线程覆盖多个仓库](https://github.com/pingdotgg/t3code/blob/main/docs/user/multi-repo-projects.md) | [一个任务目录覆盖多个仓库](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/model/multi-repo-projects.mdx) |
| 几个 agent 做同一件事 | 拆成几步，一步一个 agent，后一步接着前一步的代码做；也可以同一份契约各做一份，你接受其中一份。每一步、每一份 TNA 都检查和复核 | [子 agent 分担不同部分](https://github.com/pingdotgg/t3code/blob/main/docs/user/subagents.md) | [协调者把活拆开派出去](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/orchestration.mdx) |
| 中途换 agent | 可以，契约、证据、打回意见都带过去 | 可以，在同一个线程里换 | [可以，把对话交接过去](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/agents/native-chat.mdx) |
| 自动开工 | GitHub 与 Linear issue、CI 失败、告警 | [定时、webhook、issue 与 PR](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md) | Slack、GitHub、Linear、[定时](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/automations.mdx) |
| 命令行 | 覆盖每个功能，由测试保证 | [线程与工作流](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md#host-scripts-t3-thread) | [覆盖很广，agent 也能用](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/overview.mdx) |
| 应用 | 网页；桌面、iOS、Android [还在实验](#实验桌面手机中转)，没上架商店 | 桌面、网页、iOS、Android | 桌面、iOS、Android，配对服务器后可用浏览器 |
| 手机怎么连回电脑 | 局域网、Tailscale 或自己的域名。自己部署的[端到端加密中转](docs/tna/relay.md)[还在实验](#实验桌面手机中转)，不用注册 TNA 账号 | 局域网、Tailscale，或登录账号走 [T3 Connect](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) | 局域网、Tailscale，或登录账号走 [Orca Relay](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/mobile.mdx) |
| 支持的 agent | 自带 pi，另有 3 个完整实测，其余走 ACP | 内置 9 个以上，其余走 ACP | 任何能在终端里跑的 agent |
| 公司使用 | 私有部署的服务端：单点登录、多租户、审计导出 | [按机器下发的管理策略](https://github.com/pingdotgg/t3code/blob/main/docs/user/managed-policy.md) | [统一下发的配置，支持单点登录](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/managed-configuration.mdx) |
| 使用数据 | 不发送 | [默认发送最少量](https://github.com/pingdotgg/t3code/blob/main/docs/user/telemetry.md)，可关 | [可选](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/telemetry.mdx)，可关 |
| agent 在哪里跑 | 你的电脑，或给团队用的一台服务器 | [任何连得上的机器](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) | [你的电脑、SSH 主机、服务器或云虚拟机](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/ways-to-run.mdx) |

以上按各项目自己的文档核对，日期是 2026 年 12 月 23 日。两家更新都很快，现状以链接为准；哪一行写错了，请[告诉我们](https://github.com/sundjly/perimeter-agent/issues)。

**选 T3 Code**：你喜欢一轮一轮地带着 agent 走，或者想用现成的中转，登录就行；TNA 的中转要自己部署，而且还在实验。

**选 Orca**：你想要一个完整的工作台，终端、编辑器、浏览器与设计模式、SSH 与云主机、Slack 里的 Bot 都在一处，可选的 agent 也最多。

**选 TNA**：你想让产品在自己没空的时候也越来越顺手；或者同时在跑的活多到盯不过来，慢的地方是交代清楚和放心验收。TNA 还很新，应用刚做出来、还没上架，PR 目前只能开到 GitHub。

同类里还可以看看：[Paradev](https://github.com/paradevai/paradev)（原名 Superset）也是并行 agent 的桌面工作区，付费提供云主机；[Claude Squad](https://github.com/smtg-ai/claude-squad) 用 tmux 在终端里做同样的事；[Vibe Kanban](https://github.com/BloopAI/vibe-kanban) 也按任务组织，但已宣布停止运营。

## 一个任务怎么走

1. **交办。** 写一句话，或者让带标签的 GitHub / Linear issue、失败的流水线、线上告警自己建任务。
2. **确认契约。** 目标、验收标准、约束、预算、自主程度、由哪个 agent 做。也可以拆成几步分给不同的 agent，比如 Codex 写后端、Claude Code 写前端、pi 补测试：同一个仓库里，后一步从前一步做完的代码接着做，每一步有自己的检查、改动和 PR；前面返工了，后面的自动搬到新代码上。拿不准的事可以多勾几个 agent，各做一份，接受其中一份，其余自动取消。要改哪条就点哪条。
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

要分给几个 agent，确认时一步写一个，后一步接着前一步做：

```bash
tna confirm 3f9a21c0 --step codex="给登录接口加上限流" --step claude="登录页上显示多久后能重试"
```

每条接口都有对应的命令，漏一条测试就不过。脚本里加 `--json`，全部命令看 `tna help`；`tna login https://tna.example.com` 连团队的服务端。验收仍然要真的看：`tna accept` 会逐块带你看完必看的内容，脚本里则要逐个点名。

## 安全

- agent 只在自己的独立检出里改动，你的工作目录不受影响；你接受之前不推任何东西。
- 每次工具调用先裁决：读凭据文件、改 CI 配置直接拒绝；认得出的不可逆操作和推送停下来等人；说不清的由过滤 agent 先看。名单在 [`config/policy.yaml`](config/policy.yaml)，不可逆操作的识别规则在代码里，名单写没写都管。
- 每次裁决都记进哈希链审计，改动或缺行都能查出来。
- 不可逆的动作永远要人确认，任何自动验收都覆盖不到。
- 走 ACP 接入的 agent 必须先请求许可才能改文件、跑命令；不问就做的会被停掉。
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
| pi（自带，不用装） | 内置引擎，每次工具调用先过策略 | `tna key openrouter`，或开着 Ollama / LM Studio |
| Gemini CLI、Goose 与其他 ACP agent | ACP | 各自的登录方式 |
| Perimeter 网关（团队部署，可选） | 网关协议 | 由管理员配置 |

它们都在同一个列表里，守同一份策略，进同一份审计，用同一套记忆与验收。同一个任务可以从 Claude Code 换到 pi，也可以各做一份来比；一个写、另一个复核。

装了两个以上时，默认由另一个来复核。Claude Code、Codex、OpenCode 用真实程序，pi 用 OpenRouter 上的真实模型，都跑通过「起草 → 执行 → 系统检查 → 独立复核 → 待审阅」；pi 的其他服务商与 Ollama 用模拟服务测过，没有逐家实测。Gemini CLI 与 Goose 只按协议实现，没有实测。

```bash
npx tna-cli doctor --probe
```

检查每个 agent 是否能用，会真的各问一句话。

### 没装 agent 也能用

TNA 自带 [pi](https://github.com/earendil-works/pi)。存一把模型的 API 密钥就能开工，写和复核自动用两个不同的模型：

```bash
npx tna-cli key openrouter
```

也可以用 `anthropic`、`openai`、`google`、`deepseek`、`moonshotai`、`zai`、`xai`。开着 Ollama 或 LM Studio 时会自动认出来，不要密钥，代码不离开你的电脑。密钥存之前会真的用它问一句，只存在本机、只有你能读；不会传给 agent 执行的命令，策略也不许 agent 去读。桌面应用的欢迎页里可以直接填。费用由服务商按量收，每个任务的预算由 TNA 卡住；本地模型没有报价，费用记为 0。

## 给团队用

一份配置文件加一个进程（SQLite，单机）。支持 OIDC 单点登录、多租户、访问令牌、MCP 接入、按已验收需求点计费、整租户导出与审计导出。见[部署说明](docs/tna/README.md#部署服务端)与[配置示例](config/tna.example.yaml)。

度量以「每小时人的注意力交付多少通过验收、14 天没出逃逸缺陷的需求」为准（VOAH），不数生成了多少行代码。

## 实验：桌面、手机、中转

这三样做出来了，但还没在真实条件下用过。上面的命令行和本机网页不依赖其中任何一样；想试可以试，出了问题请[告诉我们](https://github.com/sundjly/perimeter-agent/issues)。

| | 现在到哪一步 |
|---|---|
| 桌面应用 | 每次打包后在 macOS、Windows、Linux 上自动打开走一遍。签名和公证还没用真实账号跑过；没配证书的版本，第一次打开系统会警告 |
| 手机应用 | 在 iOS 和 Android 的模拟器里走通，真机没测，没上架商店 |
| 中转 | 只在 Cloudflare 的本地运行时里测过，还没往真实账号上部署过 |

![手机应用：收件箱、批准一条命令、确认契约、断线时存下的事](docs/images/phone.webp)

**桌面**（macOS、Windows、Linux）：某一版的应用打包成功时，安装包挂在那一版的 [Releases](https://github.com/sundjly/perimeter-agent/releases) 上；没有就是那一版没打出来。自带运行时；关掉窗口 agent 接着干活，要你时角标和通知会提醒。Windows 上本机的 agent 跑在 WSL 里。

**在外面也连得上**：`tna relay deploy` 把中转放进你自己的 Cloudflare 账号，免费套餐就够。电脑主动连出去，不用开端口；手机能直连就直连，不能就走中转，中转只搬运密文。原理与限制见[中转](docs/tna/relay.md)。

**手机**（iOS、Android）：在电脑的「设置 → 手机与设备」里扫码配对。要你选的事就地作答，看证据进网页版；断线时看得到上次的内容，交办先存着，连上再发。没装应用，用相机扫同一个码就能在浏览器里用；配了中转，还可以添加到 iPhone 主屏幕当应用用。

安装、配对、通知与安全细节见[桌面应用与手机应用](docs/tna/apps.md)。

## 开发

```bash
npm ci && npm test
```

```bash
npm run tna:demo
```

演示用模拟模型跑一整个跨仓库需求，不需要网络和凭据。设计见 [technical-design.md](docs/tna/technical-design.md)，做到了哪一步、哪些还没量过见 [PRD 对照](docs/tna/prd-coverage.md)；底层的 Perimeter 网关（可独立部署的沙箱化 agent 运行时）见 [gateway.md](docs/gateway.md)。

## 许可证

[Apache-2.0](LICENSE)
