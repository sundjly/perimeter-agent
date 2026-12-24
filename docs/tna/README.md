# TNA（任务原生 agent 系统）

人按任务委派、确认验收契约、回答决策、审阅结果；agent 在后台执行。TNA 是控制面：任务状态、记忆、审阅与调度在这里，代码由一个列表里的 agent 执行：本机装好的 Claude Code、Codex、OpenCode 等，自带的 pi，以及可选的 Perimeter 网关。设计见 [technical-design.md](technical-design.md)，接口见 [http-api.md](http-api.md)，桌面与手机应用见 [apps.md](apps.md)。

做到了哪一步、哪些没做到、哪些还没量过：[PRD 对照](prd-coverage.md)。

## 用本机的编码 agent

在 git 仓库里运行 `npx tna-cli`（装好后命令是 `tna`）。第一次会找出已登录的 agent、认出测试命令，在 `~/.tna` 生成配置，再打开带登录信息的地址。登录后换成 30 天的会话 cookie，刷新不用重新登录。

没装任何 agent 时用自带的 pi，见[下文](#自带的-pi)。团队部署也可以这样执行：配置里写 `agents`；同时写 `gateway`，网关就成为列表里 id 为 `gateway` 的一个 agent，见[与网关一起用](#与网关一起用)。

| 键 | 说明 |
|---|---|
| `agents.default` / `workspaceRoot` | 缺省用哪个 agent；每个任务每个仓库在这里有一份独立检出 |
| `agents.list[]` | `id`、`kind`（`claude` / `codex` / `acp` / `pi`）、`command`、`args`、`model`、`fastModel`（起草）、`planModel`、`models`（界面上可选的）、`env`、`passEnv`、`prices` |
| `agents.approvalTimeoutMs` / `stallTimeoutMs` | 等人批的上限（缺省 24 小时）；多久没动静就停掉（缺省 15 分钟） |
| `agents.sandbox` | `sbx`：agent 与验收命令都放进 Docker Sandboxes，见下文；缺省 `none`。没有官方模板的 agent 要在 `agents.list[].kit` 写明用哪个 |
| `agents.web` / `auditFile` / `stateDir` | 是否允许上网，缺省否；哈希链审计文件；会话状态目录 |
| `projects[].executor` | 项目缺省的 `{ agent, model }` |

- 每次工具调用都先裁决。`config/policy.yaml` 的名单与内置的不可逆操作识别取更严的那个，要人批的进收件箱。程序说不清的先由过滤 agent 看：缺省用默认 agent 的 `fastModel`，没写就不开，这时说不清的照旧放行并在审阅卡上标「没有过滤 agent」。`models.approvals` 换成别的 agent 或模型，写 `off` 关掉；单个项目用 `tna project filter <项目> --no-on` 停用，停用后说不清的每一步都问人。**这是决策层，不是沙箱**：agent 以启动 TNA 的用户身份运行，不可信的代码请开启下一节的沙箱。
- 委派时可选 agent 与模型；做到一半也能换，新的 agent 从现有改动、契约与反馈接着做。
- 独立验证缺省用别的 agent；只装了 Claude Code 时用它的另一个模型（缺省 opus）。`models.verifier.different` 可改。执行与验证是同一个模型时，高风险任务的独立验证记为不可用，风险等级随之提高。
- 有的 agent 不报花费（Codex、部分 ACP），费用按 0 记，美元预算也就不起作用；给它配 `prices` 后按用量折算。时间预算始终有效。

### 自带的 pi

本仓库最早的执行端就是基于 [pi](https://github.com/earendil-works/pi) 做的。现在它是列表里的一个普通 agent，与 Claude Code、Codex 走同一条路：同一套策略、审批、审计、记忆、独立检出、换手、比稿与沙箱。引擎随安装包带着，不增加安装时的依赖。

```bash
tna key openrouter
```

- **密钥。** 可用 `openrouter`、`anthropic`、`openai`、`google`、`deepseek`、`moonshotai`、`zai`、`xai`。粘贴时不显示；存之前真的问模型一句，问不通就不存。放在数据库旁边的 `keys.json`（权限 600），`tna key` 看现状，`tna key <服务商> --remove` 删掉；脚本里用 `--token -` 从标准输入给。没存过时也认 `OPENROUTER_API_KEY` 这类环境变量，但那样 pi 排在已登录的 agent 后面，免得不知不觉按量计费。
- **本机模型。** 开着 Ollama 或 LM Studio 会自动认出来，不要密钥。
- **模型怎么写。** 「服务商/模型」，如 `openrouter/anthropic/claude-sonnet-5.6`、`ollama/qwen3-coder`。别的 OpenAI 兼容接口给 `baseUrl` 与 `keyEnv`，这时 `model` 就是那边的模型名。比这一版 TNA 更新的型号照样能用，报价先按同系列的算。Amazon Bedrock 没有带上。
- **密钥碰不到命令。** 它经标准输入交给 pi 的进程，不进环境变量，agent 执行的命令读不到；策略也拒绝 agent 读写 `keys.json` 和 Claude Code、Codex、OpenCode 的登录文件。本机模式下命令仍以你的身份运行，要彻底隔开就开沙箱：pi 的进程和密钥留在本机，只有命令进沙箱。
- **费用。** 每次模型调用都记账，到任务预算就停。本机模型和自定义接口没有报价，费用记为 0，可以配 `prices`。

实测过的是 OpenRouter 上的几个模型；其余服务商与本机模型用模拟服务测过，没有逐家实测。

### 与网关一起用

`agents` 与 `gateway` 都写上，网关就和本机的 agent 并列：交办时可以选它，做到一半可以换进换出，也能参加比稿。工作区由 TNA 准备并共用，所以 `gateway.workspaceRoot` 必须与 `agents.workspaceRoot` 相同。它改的东西收尾时同样按策略复查，越界的还原。网关的运行没有 TNA 的记忆工具，自主等级 L1 改为先批计划再动手。只写 `gateway` 的旧配置不用改。

### 用 Docker Sandboxes 隔离

```bash
tna sandbox on
```

先装好 [`sbx`](https://docs.docker.com/sandboxes)（0.48 以上）并 `sbx login`，再用 `sbx secret set anthropic`（Codex 是 `sbx secret set openai --oauth`）把 agent 的登录交给它保管：沙箱读不到本机的 `~/.claude` 等登录信息。用 Claude 订阅而不是 API key 的，按 Docker 的说明要在 `sbx run claude` 里 `/login`；之后别的沙箱能不能沿用这次登录，我们没有验证过，稳妥的是给一个 API key。`tna doctor` 检查 `sbx` 装没装、版本够不够、能不能用；`--probe` 问的是本机的 agent，查不到沙箱里的登录。

| 在沙箱里 | 留在本机 |
|---|---|
| agent 与它执行的命令；这个任务的检出 | 任务账本、契约、策略裁决、审批、审计日志、推送用的凭证 |
| 验收命令、预览、性能对比：另开的沙箱，agent 碰不到 | 独立验证的结论与风险评估 |

- **为什么是 `sbx`，不是直接 `docker run`。** 普通容器与宿主共用内核；agent 还要能自己构建镜像时，就得把 `docker.sock` 交出去，等于交出整台机器。`sbx` 给每个沙箱一个独立内核的微型虚拟机和自己的 Docker，凭证由宿主代理注入、沙箱里拿不到，出网按域名放行。这些自己用 `docker run` 拼，都要另写另维护。普通 Docker 仍用来部署团队服务端（`deploy/tna.Dockerfile`）。
- 每个任务的沙箱在任务结束后删除。策略仍然逐条裁决：沙箱管「能碰到什么」，策略管「该不该做」。
- 支持 macOS 14+（Apple 芯片）、Windows 11、带 KVM 的 Linux。多数云主机没有嵌套虚拟化，服务端部署前先跑 `tna doctor`。
- 按 Docker 的公开文档实现，用模拟的 `sbx` 测过，**没有在真实的 `sbx` 上跑过**。

## 命令行

界面能做的，命令行都能做：`tna help` 列出全部，`tna help <命令>` 看参数。参数由接口的结构生成，每条接口都有命令由测试保证。

```bash
tna delegate "给登录接口加上限流"
```

- **启动。** 需要服务而它没在运行时，自动在后台启动。`tna up` / `stop` / `restart` / `status` / `logs` 管这个后台进程；停掉不丢任务，下次接着做。
- **编号。** 任务编号写前几位就行，`tna tasks` 里显示的那 8 位可以直接用。
- **脚本。** `--json` 输出接口原样的 JSON，`--out <文件>` 写进文件（权限 600），长文字用 `--<字段>-file <路径>`，`-` 表示标准输入；整个请求体也可以用 `--data '{…}'` 给。成功返回 0，被拒绝或出错返回 1，参数不对返回 2。`tna wait` 等到任务需要你或结束，失败和取消返回 1。
- **验收。** 在终端里 `tna accept` 把必看的内容一条条给你确认；脚本里必须用 `--inspected` 逐个点名区块，没有一键跳过，这样的验收记为没有查看记录。不可逆的任务照样要确认两次。
- **连团队的服务端。** `tna login https://tna.example.internal` 在浏览器里确认，命令行拿到的是同一份会话，浏览器退出它也失效。CI 里设 `TNA_URL` 与 `TNA_ACCESS_TOKEN`，能做什么由令牌的权限决定。
- **agent 不能用。** 策略拒绝 agent 执行 `tna`，命令行自己也拒绝在 agent 的进程里运行：验收和授权只能由人来做。这两道拦的是顺手调用；要防刻意绕过，请开启沙箱。

## 它没告诉你的事

`tna tonight`（实验）：你不在的时候，几个没见过这个产品的人来用它，撞到的毛病在副本里修好，再换一个不知情的人照走一遍，仍然不顺的不端上来。没人能点头，所以不可逆的命令一律不做，说不清的由另一个模型判断，拿不准就不做。目前只支持 Claude Code。真实模型只在一个开源待办应用上跑过一次：3 个人撞到 4 处，4 处都修好并由另一个人走通，约 11 分钟、折合 $3.5。`tna morning` 一件件看前后对比，留的提交到单独的分支，扔掉的同类以后不再端上来。

`tna decided` 列出 agent 替你定下的事，每件附改动前后的实跑结果。一行答完：回车都可以；`2` 改成清单上的另一种；`2 按打折前算，4` 说自己想要的。改口的会拼成一段话给写代码的 agent，它改完再运行一次就只核对那几条。

- **自动问。** `tna guard --ask` 装进 Claude Code，每次收工由它用自带的选择框问你。改过的测试期望也交给这一步对着你的原话判断，不再单独拦；跳过、删掉的测试照样退回去。
- **请求从哪来。** 默认取提问钩子记下的最近一个会话；没装钩子就用 `--asked "你当时怎么说的"`。
- **用谁的模型。** 装好的第一个 agent 的登录，Claude Code 上用 Sonnet；`--model` 换一个。改动和周围的源码会发给它。
- **记在哪。** 点过头的在 `.tna/decisions.jsonl`，跟着仓库走，建议提交。看到哪儿了、还没答的清单只在 `.git/tna/`。
- **脚本。** `--json`；有没答的退出 1，没查成退出 2。

## 收工检查的账

`tna guard` 装好后，`tna check --stats` 看最近 30 天查了几轮、几轮不用你管（`--days`、`--json`）。账只在本仓库的 `.git/tna/`。

和 PRD 的「零注意力任务占比」相比，它数的是 agent 改过代码的收工轮次而不是经策略自动验收的任务，只把钩子没找你的轮次算进去（其余一律不算），所以只是一个下限代理；服务端的指标另算。

## 自己开的会话也带上记忆

在仓库里运行 `tna guard`，之后本机 TNA 在运行时，你自己开的 Claude Code 会话会带上这个项目记下的记忆。会话开头的一行提示里有清单编号：`tna context show <清单编号>` 看带了什么，`tna context remove <清单编号> <记忆编号>` 以后不再带。

- TNA 没在运行、仓库没登记：什么都不发生。服务太忙、约四秒问不到：照常开会话，只提示这次没带上。
- 最多约一万字符（Claude Code 的上限）；放不下的只列标题，agent 用命令打开；标题也放不下的写明还有多少条，agent 用命令搜。
- 只接本机的 TNA；`tna login` 连的团队服务端不接。只接 Claude Code。
- 不想要：`tna guard --no-memory`。

在真的 Claude Code 2.1 上跑过：同一个问题，服务开着答对，关着答不知道。

## 运行演示

```bash
npm run tna:demo
```

不需要 Docker、网络和任何凭据：mock 模型 → 模型网关 → 网关 → TNA，在临时目录里建五个真实 git 仓库（四个站点、一个接口网关）。终端打印地址、令牌和用户名 `lin`。启动后经公开接口派发一个跨仓库需求和一个单仓库 bug，并记几条记忆；库里的数据都是真实流程跑出来的。Ctrl-C 结束并删除临时目录。

建议走法：确认需求契约（旧版活动页点「不做」）→ 回答管理台的版本冲突决策 → 审阅聚合结果 → 在上下文清单里纠正旧埋点规范，看只有商城子任务重跑 → 接受。

mock 模型只认识演示场景。自己输入的其它任务只会在 `CHANGES.md` 记一笔。只有明显的寒暄和提问会当成闲聊；万一判错，点结果上的「仍然建任务」。

| 变量 | 作用 | 缺省 |
|---|---|---|
| `PORT` | 监听端口 | 8788 |
| `PERIMETER_TOKEN` | 登录令牌 | 随机生成 |
| `TNA_DEMO_DELAY_MS` | mock 模型每步的延迟 | 3000 |
| `PERIMETER_DEMO_REAL=1` | 接真实模型网关 | 关 |

真实模型用任一 OpenAI 兼容端点，执行与验证要用两个不同的模型：

```bash
PERIMETER_DEMO_REAL=1 TNA_DEMO_UPSTREAM_URL=https://<端点>/v1 TNA_DEMO_UPSTREAM_KEY=<密钥> \
PERIMETER_MODEL=<执行模型> PERIMETER_VERIFIER_MODEL=<验证模型> npm run tna:demo
```

用量按 `TNA_DEMO_PRICES=输入,输出,缓存读`（每百万 token 美元）计费，不填按 3,15,0.3。已有模型网关时，改用 `PERIMETER_MODEL_GATEWAY_URL` 与 `PERIMETER_MODEL_PROXY_TOKEN`。**演示网关不隔离 agent 执行的命令**，请在一次性的机器或容器里跑。

真实模型跑通过一次完整闭环（两个低价推理模型，演示仓库）：起草两份契约、三个子任务并行、独立验证、纠正记忆后重跑、接受并推送四个分支。那一轮共 65 次模型调用、供应商实扣约 0.025 美元。要知道的几点：

- 推理模型会把思考算进输出上限，起草与验证的上限因此是 16000 token。端点余额不够覆盖上限时返回 402，契约页会写明原因并给出通用模板。
- 模型网关的出口检查会拦下像真密钥的字符串，包括测试里编的假令牌。被拦后重试会换全新的工作区。
- 前沿模型没有跑过完整闭环。

## 界面

左侧栏是全部任务，分「需要你 / 进行中 / 已结束」：橙点表示在等你，点开直接到该去的页面（审阅、契约或任务）。「需要你」的内容和顺序跟收件箱一致，由服务端排；子任务并在父任务里，只有收件箱点名时才单独出现。

任务页左边是过程：你交办的话、关键节点，中间步骤折成一行，点开才看；失败的证据和没通过的独立验证不折。要你做的事停靠在底部输入框上方。在任务页发消息默认补充给这个任务，切到「交办别的事」才重新判断归属。

| 按键 | 作用 |
|---|---|
| ⌘K / Ctrl+K | 搜任务、页面和操作 |
| ⌘B / Ctrl+B | 收起或展开侧栏 |
| C | 交办新任务 |
| 1–9，↑ ↓ | 选中决策选项；回车才提交，因为决定不能撤销 |
| J / K | 在列表里上下移动；审阅页里换上一件、下一件 |
| A / R / E | 审阅页：走到「接受」（回车才算数，还有没看的就带去看）/ 写修改要求 / 展开或收起全部证据 |
| Enter / Shift+Enter | 发送 / 换行 |

**设置。** 侧栏左下角的设置图标（或 ⌘K 搜「设置」）里选语言、配色（石墨、海洋、森林、暮光、琥珀、玫瑰）、深浅（跟随系统 / 浅色 / 深色）和要不要毛玻璃。选择存在服务端，跟人走，换台电脑也一样。系统开了「降低透明度」或「提高对比度」，或浏览器不支持背景模糊时，自动换成不透明面板。风险色、「等你」的橙色和图表颜色不跟主题变。

**语言。** 中文或英文，默认跟随浏览器；登录页右上角也能切。界面、系统生成的提示和历史记录都跟着变，库里存的仍是中文原文，换语言不改数据。人和 agent 写的内容（任务标题、判据、反馈、报告）不翻译；agent 按任务目标所用的语言写。接口报错的 `message` 也仍是中文。

**提醒。** 标签页在后台时，新出现的决策、审阅和例外会弹系统通知，点开直接到那件事；一次来得多就合成一条。需要浏览器授权，可在设置里关掉。装成应用后图标上显示待处理件数。

**装成应用。** 用 Chrome 或 Edge 打开时，设置里有「安装」，装好后是独立窗口（需要 https，本机地址除外）。也可以用[桌面应用](apps.md#桌面应用)，它自带运行时，不用先在终端里启动。

**审阅。** 第一屏先回答能不能接受，后面跟着事实，点哪条就去看哪条；没验证的和通过的一样显眼。界面改动可以左右滑动对比前后，在图上框一块、点文档的一段或 diff 的一行都能留言，位置会带给返工的 agent，新一版里能看到那条意见处理了没有。「怎么自己验证」给出可复制的步骤，「活预览」把送审的那一版跑起来给你点。同类任务可以「合成一张卡审」：一样的改动看一次，差异逐件列。画面对比、性能对比和活预览要先给仓库配 `preview` / `perf`；`tna add` 认得出常见开发服务器和静态页面时会提议一份，确认后写入。

**接管。** 在本机用 demo 模式访问时，接管后会显示工作区路径，可以复制 `cd` 命令，或直接用 VS Code、Cursor、Zed、JetBrains 打开。改完点「提交结果」，走和 agent 一样的检查与审阅。

**语音。** 浏览器支持时，输入框旁有麦克风（需要 https 或本机地址）。识别由浏览器完成，多数浏览器会把录音传到厂商的服务器，第一次用会先提示；识别结果只落进输入框，不会自动发送。

**手机。** 首选[手机应用](apps.md#手机应用)。只用浏览器也行：设置里打开「推送到这台设备」后，页面关着也能收到。iPhone 要先「添加到主屏幕」。手机适合做决策和低风险审阅，要细看的会建议到电脑上。

**链路。** 任务页右侧图标条里的「链路」回答三个问题：时间去哪了（等人、模型、工具、排队各占多少）、每一步什么时候开始花了多久、哪一步出了问题。没有步骤在跑的长空档默认压窄并标出来，点「按真实比例」还原。需求按子任务分泳道。「导出」给出 OTLP JSON 和链路编号，模型网关的审计日志里是同一个编号。

**观测。** 左侧「观测」看一段时间内全局的情况：执行槽、排队、出错、被策略拦下的操作、每类步骤的耗时，以及（管理员）接口耗时。「校验一遍」会重算事件日志的哈希链，指出从哪一条起对不上。

**度量。** 每个团队相对自己基线的倍数、每周走势与目标线、PRD §11 的全部指标。每项都写明口径和分子分母；没有数据写「暂无数据」，没有锁定的基线写「未校准」。

**管理。** 令牌、基线与规模复核、账单、出站通知、审计与导出。普通成员只看得到自己的令牌；项目负责人多出成员和基线；其余只给管理员。成员与负责人在配置文件里改，页面只读。

**打断。** 设置里可以把每日上限调得比管理员更低，设免打扰时段和摘要时间。不可逆的确认和挡着别人的事不受影响。

**上下文清单。** 记忆放得下就全给 agent；放不下时相关的给全文，其余每条给一行标题，agent 自己打开。清单里写着每条为什么在、是展开读过、agent 说用到了，还是没看到用过。目录里有一行不等于用上了，真模型会不会打开对的那行还没有测过。

**项目知识。** 契约模板、导入约定、技能、装载策略、校准各一个分页，由项目负责人维护。新项目先到「导入约定」扫一遍仓库，确认要留的条目；做过几次的同类任务，在任务页把契约「存为模板」，下次在收件箱里看过内容就能确认。「校准」会在审阅队列里混入带已知缺陷的假任务，作出决定后马上告诉本人；缺省关闭，开启前先和团队说一声。

除了设置，界面不保存任何状态，也不写浏览器存储：侧栏收起状态和草稿刷新后不保留。

## 部署服务端

```bash
npm run tna -- /etc/tna/tna.yaml      # 或设置 TNA_CONFIG
```

示例见 [config/tna.example.yaml](../../config/tna.example.yaml)。先起模型网关和 Perimeter 网关，再起 TNA。配置在启动时严格校验，不认识的字段、缺失的环境变量都直接报错退出。SIGTERM / SIGINT 依次停 HTTP、调度、执行器、数据库。

### 用公司账号登录

在 `auth` 下加 `oidc`（示例见配置文件），并在 IdP 登记回跳地址 `https://<你的域名>/auth/oidc/callback`。组到租户的映射沿用 `groupTenants`；IdP 要把组放进 id_token。想让会话超过 id_token 的有效期，需要 IdP 肯发 refresh token（多数要加 `offline_access`）。只对本地假 IdP 测过，没有接过真实的。

### 让别的 agent 委派给 TNA

在「管理 → 令牌」新建一个，然后按工具配置。令牌只能委派、评论、回答选择题和要求修改，验收仍由你来。

```bash
# Claude Code：远程 HTTP
claude mcp add --transport http tna https://tna.example.internal/mcp --header "Authorization: Bearer $TNA_ACCESS_TOKEN"
```

```toml
# Codex：~/.codex/config.toml，走 stdio
[mcp_servers.tna]
command = "tna"
args = ["mcp"]
env = { TNA_URL = "https://tna.example.internal", TNA_ACCESS_TOKEN = "tna_tok_…" }
```

```json
// Cursor：.cursor/mcp.json
{ "mcpServers": { "tna": { "url": "https://tna.example.internal/mcp", "headers": { "Authorization": "Bearer tna_tok_…" } } } }
```

`TNA_URL` 除本机外必须是 https。上面三段按各工具的公开配置格式写，仓库里只用自写的 MCP 客户端测过协议，没有在这三个工具里实际跑过。

### 账单

`billing` 配好单价后，「管理 → 账单」按月列出审阅席位（当月有审阅动作的人）和已验收需求点，可下载 CSV、JSON。返工与失败任务的模型费用列出但不收；验收过又在 14 天内出缺陷的需求冲减。**没有接支付渠道，不会扣款，也不开发票。** 到达预算的 80%、100% 时在管理员的收件箱里提醒。

### 整租户导出与校验

「管理 → 审计与导出」下载 NDJSON，然后离线校验：

```bash
tna verify-export tna-export-2026-01-31.ndjson
```

个人记忆不在内，只报数量，由本人在记忆库导出。

## 配置参考

| 字段 | 说明 |
|---|---|
| `server.host` / `port` | 缺省 `127.0.0.1:8788` |
| `server.allowedOrigins` / `allowedHosts` | production 必须给精确的 https origin |
| `server.publicUrl` | 可省；写进 PR 正文与 issue 评论的任务链接 |
| `db` | SQLite 文件路径；相对路径以配置文件目录为基准（其它路径同） |
| `policyFile` | 缺省 `config/policy.yaml`；应与网关用同一份 |
| `tenants[].id` / `admins` / `projects` | 租户与项目 |
| `projects[].owners` / `members` / `aliases` / `taskTypes` | 成员与归属。`aliases` 要写全大家口头叫的名字（含各站点名），否则多项目时会要求指明项目 |
| `projects[].templates[]` | 契约模板，每种任务类型最多一份；写法见示例配置。界面里也能存、改、停用 |
| `projects[].defaults.budget` / `autonomy` / `maxAutonomy` | 默认预算（分钟、美元、打断次数）与自主程度 |
| `repos[].id` / `source` / `checks` | 仓库 id 全局唯一；`source` 是本机 git 仓库；`checks[].command` 必须是策略直接放行的命令。没有 `source` 的仓库全局最多一个 |
| `repos[].github` | 可省，见[代码托管、需求工具与发布](#代码托管需求工具与发布)。`repo`（owner/name）、`tokenEnv`、`base`（缺省为仓库默认分支）、`apiUrl`（企业版） |
| `repos[].release` 或 `projects[].release` | 可省。`label`、`command`、`checks[]`、`passEnv[]`、`timeoutMin`（缺省 30）；仓库上的优先 |
| `projects[].requirements[]` | 可省。`id`、`provider: github`（`repo`）或 `linear`（`team`，团队标识如 `ENG`）、`tokenEnv`、`label`（缺省 `tna`）、`pollMinutes`（缺省 5）、`states`（Linear 状态名：`working`、`review`、`accepted`、`cancelled`）、`apiUrl` |
| `repos[].setup` / `preview` / `perf` | 可省，审阅证据用，写法见示例配置。改动前后各检出一份到临时目录里跑；命令要策略放行，预览只许监听回环。截图用 Playwright 或本机的 Chrome / Chromium / Edge（`TNA_BROWSER` 可指定路径），都没有就记为未验证 |
| `previews` | 活预览的 `max`（同时几个）与 `idleMinutes` |
| `push` | 手机推送：`subject`（mailto 或 https）、`privateKeyEnv`、`includeTitle`。私钥用 `tna push-key` 生成；换密钥后各设备要重新打开开关 |
| `auth` | `mode: demo`（`tokenEnv`、`tenant`，只允许回环地址）或 `mode: production`（`issuer`、`audience`、`jwksUrl`、`groupsClaim`、`groupTenants`，可选 `oidc`：`clientId`、`clientSecretEnv`、`redirectUri`、`scopes`、`sessionHours`、`endpoints`） |
| `gateway` | 可与 `agents` 同时写。`name`、`model`、`url`、`workspaceRoot`、`backend: local`、`serviceActor`、`credentials`、`stallTimeoutMs`、`prices` 等 |
| `models.executor.model` | 执行模型名 |
| `models.drafter` / `attribution` | 可省；`baseUrl`、`tokenEnv`、`model`、`prices`、`stream`、`timeoutMs` |
| `models.approvals` | 过滤 agent。写法同上，也可写 `{ agent, model }` 用已登录的 agent；`off` 关掉。只有本机 agent 用得上，网关有自己的裁决 |
| `models.verifier.different` | 必填，模型必须与执行模型不同；`same` 可省 |
| `webhooks.<名>` | `secretEnv`（值至少 16 字符）、`tenant`、`project`、`kind`（`generic` 缺省、`github`、`linear`、`alertmanager`、`sentry`） |
| `scheduler` | `slots`、`interruptLimit`、`askLimit`（归属拿不准时每人每天最多问几次，缺省 5）、`requireTwoPeople`、`checkTimeoutMs`、`modelTimeoutMs`、`counterMs`（每次提交花多久故意改坏代码、看检查发现不发现，缺省 60000，0 = 关）、`sweepMs` |
| `billing` | 可省。`currency`、`seatPrice`、`pointPrice`、`monthlyBudget`、`alertAt`、`hourlyRateUsd`（人工时薪） |
| `outbound` | 可省，不写就没有出站 webhook。`hosts`（精确主机名）、`signingKeyEnv`（值至少 32 字符）、`allowPrivate` |
| `schedules[]` | `id`、`tenant`、`project`、`title`、`everyMinutes` 或 `daily` + `timeZone` |

密钥只写环境变量名（`*Env`）。production 模式下，用户标识是 `issuer|sub`，`owners` / `members` / `admins` 要按这个格式写。

## 代码托管、需求工具与发布

都不是必需的：不配时，交付止于 `source` 的 `tna/<任务号>` 分支。连接状态、最近一次同步与错误在界面的「集成」页，负责人和管理员可以立即重试。

**GitHub 交付。** 验收后先推到 `source`，再把同一个提交推到 GitHub 并开 PR；正文列出逐条验收结论、风险、独立验证结论与未验证的部分。失败时任务仍是已验收，收件箱里可以重试或放弃。从不强推：远端同名分支有别的内容就停下来问人。令牌需要读写代码与 PR；改动涉及 `.github/workflows` 时还要 workflow 权限；没有读检查结果的权限时只看不到 CI 状态。令牌经环境变量交给 git，不进命令行参数、日志与 `.git/config`。

**PR 与 CI。** 每 1 至 15 分钟查一次（越久没动静越慢）；配了 `kind: github` 的 webhook 会更快。分支上出现审阅之后的新提交会在任务页标出来。

**发布。** 需求下的分支都到位后（有 GitHub 的是 PR 都合并），在要发布的提交的干净检出里跑 `checks`，通过后等人两次确认，再执行 `command`；`scheduler.requireTwoPeople` 打开时必须是两个人。命令跑到一半服务停止、中断或超时，不会重跑，由人看过生产环境后下结论。`command` 与 `checks` 以 TNA 服务的身份直接在本机执行，没有隔离，只应来自可信的配置文件。没有配 `release` 时，PR 合并即记为上线。

**需求工具。** 带标签的 issue 建成需求，等人确认契约才开工。确认之前，issue 的编辑会同步过来，关闭或去掉标签会取消；开工之后只记一条说明，由人决定。任务状态写回同一条评论，GitHub 另加 `tna:<状态>` 标签，Linear 改到对应类型的状态。没有 webhook 时靠轮询，此时去掉标签不会被发现（查询只返回带标签的），关闭可以。

**触发器。** 各家在自己的后台填 `https://<TNA 地址>/hooks/<名>` 与同一个密钥：

| kind | 要勾选的事件 | 作用 |
|---|---|---|
| `github` | Workflow runs、Check suites、Issues、Pull requests、Statuses | 流水线失败建修复任务（同一流水线与分支只有一个）；issue 与 PR 立即同步 |
| `linear` | Issues | 需求立即同步 |
| `alertmanager` | `webhook_configs`，`http_config.authorization.credentials` 填密钥 | 每条告警一个任务，按 fingerprint 去重 |
| `sentry` | issue、event_alert、metric_alert | 每个 issue 一个任务 |

恢复时，还没确认的任务自动取消，已开工的记一条说明。`tna/` 分支与外部 fork 上的失败不建任务。

触发建的任务默认等人确认契约。项目负责人可以在契约模板里为指定来源开 `autoConfirm`，按模板直接开工，验收照旧要人，条件见 [technical-design.md](technical-design.md) 6.0.1。

## 需要的网关设置

TNA 只支持 demo 模式、`LocalBackend` 的网关（见下面的限制），两者在同一台机器上。

| 网关环境变量 | 要求 |
|---|---|
| `PERIMETER_MODE` / `PERIMETER_TOKEN` | `demo`；令牌即 `gateway.credentials.tokenEnv` 指向的值。页面用它换会话 cookie，令牌本身不落在浏览器里 |
| `PERIMETER_WORKSPACES` | 等于 `gateway.workspaceRoot`，且 TNA 与网关看到同一个文件系统 |
| `PERIMETER_MODEL` | 等于 `models.executor.model` |
| `PERIMETER_MODEL_GATEWAY_URL` / `PERIMETER_MODEL_PROXY_TOKEN` | 指向模型网关 |
| `PERIMETER_APPROVAL_TIMEOUT_MS` | 建议 `86400000`（24 小时）。缺省 120000；上限 2147483647 |
| `PERIMETER_MAX_SESSIONS` | 建议 `500`。缺省 50 |

TNA 读不到网关的设置，启动时只能打印上面的提醒。

**审批时限。** 写敏感路径等步骤要人批。到时没人批按拒绝处理：这一步不会执行。运行做完后 TNA 扣下结果来问你：重新尝试，或按没有执行的结果提交审阅（记为未验证）。时限仍要长到人回得来，免得多跑一轮。等待期间运行不占执行槽，停滞判定（`stallTimeoutMs`）不计时，网关也不会把这个会话当空闲回收（用秒级的值测过，没有真等过 24 小时）。等审批时重启网关的情况没有测过。

**会话。** 一个任务的每个仓库占一个会话，验收或取消时释放；空闲 30 分钟的会话被网关回收（工作区保留），之后返工、验收照常。`PERIMETER_MAX_SESSIONS` 要盖住 30 分钟内活跃过的任务加上正在等审批的任务，超出后新的运行会失败。空闲时限在 demo 模式下不可配置（网关命令行只在 production 模式读 `PERIMETER_IDLE_TIMEOUT_MS`）。

## 限制

- **尚不支持 production 网关（docker / kubectl 后端）。** 判据命令和改动快照由 TNA 在本机工作区里直接执行，没有隔离。要支持需要：判据命令和快照改在沙箱里执行（TNA 装配同一后端，或网关提供执行接口）；工作区不在 TNA 本机时的 clone 与交付走 git 代理；网关能按会话选仓库（现在一个实例只有一个 `PERIMETER_REPO_URL`）；服务身份与审批人的 bearer 能自动续期。
- 代码托管只支持 GitHub；没有 GitHub 的交付止于本机 `source` 的 `tna/<任务号>` 分支。TNA 不自动合并。后续任务从 `source` 的默认分支开始，PR 合并后要自己把 `source` 更新到最新。
- GitHub、Linear、Alertmanager、Sentry 的对接只对本机的假服务端测过（按官方文档的签名与格式实现），没有用真实账号跑过；令牌所需的最小权限也没有在真实账号上核过。
- PR 正文与 issue 评论按任务原话的语言写：有中文就是中文，否则是英文。
- 令牌的主人离开公司后，令牌要人工撤销，或等他从配置的成员里去掉：TNA 不向 IdP 回查。
- TNA 的 production 登录和带 bearer 的网关凭证没有对真实 IdP 测过；bearer 从环境变量读取、不会轮换。
- 单进程、单 SQLite 库，不支持水平扩展。
- 推送没有对真实厂商的推送服务发过（加密用 RFC 8291 的例子核对，收消息在真实 Chromium 里测过）；语音识别只用替身测过。
- 端到端测试用 mock 模型，没有验证过任何真实模型的产出质量。
- 导入与提炼出的记忆以中文写成，英文界面里也显示中文。
- 埋点样本与技能评测没有用真实模型或真实审阅人验证过，检出率要跑起来才有意义。
- 审批在 TNA 停机期间既发起又超时的，TNA 不会发现：这一步没有执行，任务仍可能按完成提交审阅。

## 规模检查

```bash
npm run tna:load
```

100 个任务同时委派并确认，执行槽 8；网关和 TNA 各一个子进程。核对全部到达待审阅、运行不丢不重，运行期间收件箱接口最慢 < 1 s、上下文清单接口最慢 < 2 s（PRD §10.2），不达标退出码 1。`TNA_LOAD_TASKS`（上限 100）、`TNA_LOAD_SLOTS` 可调。mock 模型零延迟，结果只说明控制面自身的开销。

## 离线评测

```bash
npm run tna:eval                        # 归属判断（不调模型）、风险引擎
npm run tna:eval -- --model claude      # 另用模型跑归属独立样本（真的调用模型）；也可给 claude/haiku、codex 或配置文件路径
npm run tna:eval -- /var/lib/tna/tna.sqlite --history [--actor <id>] [--model claude]   # 用你改过的归属给归属判断打分
npm run tna:eval -- /var/lib/tna/tna.sqlite   # 另加记忆编译回放
npm run tna:eval -- /var/lib/tna/tna.sqlite --policy change.json --project shop [--tenant default]   # 另加装载策略对比
```

归属准确率（阈值 95%）和风险引擎 R3 召回 / 精度（100% / 95%）用合成标注样本，不代表真实流量。归属的两份设闸样本是**开发样本**（调规则时看着的）；独立样本和盲测样本只报告、不设闸。风险引擎的 100% 是在照着调过规则的样本上；另一套写规则之前就定下的 113 个样本，判为 R3 的是 103 个（91.2%），判为 R2 或 R3 的 107 个（94.7%），其余 6 个判 R1，没有一个判 R0。要看认得出多少，看这组数。`--history` 默认不打印消息原文，`--show-text` 才打印；它用任务现在的标题重建当时的候选，是近似值。给了库文件时把每份上下文清单重新编译，必须逐份一致；库文件只复制不改动，含已彻底删除记忆的清单跳过。报告带样本量，任一项不达标退出码 1。阈值在 `scripts/tna-eval.ts` 开头。`change.json` 只写要改的参数，如 `{"tokenBudget": 9000}`；命令只比较，切换要在界面里做。

## 测试

```bash
node --test tests/tna-server-config.test.ts
node --test tests/tna-e2e-loop.test.ts      # PRD §9 闭环，约 30 秒
node --test tests/tna-e2e-crash.test.ts     # kill -9 恢复与网关重启，约 20 秒
node --test tests/tna-e2e-idle.test.ts      # 会话回收与长时间等审批，约 15 秒
node --test tests/gateway-cli-env.test.ts   # 网关的两个环境变量
```
