# TNA（任务原生 agent 系统）

人按任务委派、确认验收契约、回答决策、审阅结果；agent 在后台执行。TNA 是控制面：任务状态、记忆、审阅与调度在这里，代码执行走本仓库的 Perimeter 网关。设计见 [technical-design.md](technical-design.md)，接口见 [http-api.md](http-api.md)。

## 运行演示

```bash
npm run tna:demo
```

不需要 Docker、网络和任何凭据：mock 模型 → 模型网关 → 网关 → TNA，在临时目录里建五个真实 git 仓库（四个站点、一个接口网关）。终端打印地址、令牌和用户名 `lin`。启动后经公开接口派发一个跨仓库需求和一个单仓库 bug，并记几条记忆；库里的数据都是真实流程跑出来的。Ctrl-C 结束并删除临时目录。

建议走法：确认需求契约（把旧版活动页点「不做」，并删掉它那条验收标准）→ 回答管理台的版本冲突决策 → 审阅聚合结果 → 在上下文清单里纠正旧埋点规范，看只有商城子任务重跑 → 接受。

mock 模型只认识演示场景。自己输入的其它任务只会在 `CHANGES.md` 记一笔。归属判断可能把「记一下」这类说法当成闲聊，换成带「改、加、修、实现」的说法。

| 变量 | 作用 | 缺省 |
|---|---|---|
| `PORT` | 监听端口 | 8788 |
| `PERIMETER_TOKEN` | 登录令牌 | 随机生成 |
| `TNA_DEMO_DELAY_MS` | mock 模型每步的延迟 | 3000 |
| `PERIMETER_DEMO_REAL=1` | 接真实模型网关 | 关 |

真实模型另需 `PERIMETER_MODEL_GATEWAY_URL`、`PERIMETER_MODEL_PROXY_TOKEN`、`PERIMETER_MODEL`（执行），以及与它不同的 `PERIMETER_VERIFIER_MODEL`（验证）。真实模型这条路径没有跑过。

## 部署服务端

```bash
npm run tna -- /etc/tna/tna.yaml      # 或设置 TNA_CONFIG
```

示例见 [config/tna.example.yaml](../../config/tna.example.yaml)。先起模型网关和 Perimeter 网关，再起 TNA。配置在启动时严格校验，不认识的字段、缺失的环境变量都直接报错退出。SIGTERM / SIGINT 依次停 HTTP、调度、执行器、数据库。

## 配置参考

| 字段 | 说明 |
|---|---|
| `server.host` / `port` | 缺省 `127.0.0.1:8788` |
| `server.allowedOrigins` / `allowedHosts` | production 必须给精确的 https origin |
| `db` | SQLite 文件路径；相对路径以配置文件目录为基准（其它路径同） |
| `policyFile` | 缺省 `config/policy.yaml`；应与网关用同一份 |
| `tenants[].id` / `admins` / `projects` | 租户与项目 |
| `projects[].owners` / `members` / `aliases` / `taskTypes` | 成员与归属。`aliases` 要写全大家口头叫的名字（含各站点名），否则多项目时会要求指明项目 |
| `projects[].defaults.budget` / `autonomy` / `maxAutonomy` | 默认预算（分钟、美元、打断次数）与自主程度 |
| `repos[].id` / `source` / `checks` | 仓库 id 全局唯一；`source` 是本机 git 仓库；`checks[].command` 必须是策略直接放行的命令。没有 `source` 的仓库全局最多一个 |
| `auth` | `mode: demo`（`tokenEnv`、`tenant`，只允许回环地址）或 `mode: production`（`issuer`、`audience`、`jwksUrl`、`groupsClaim`、`groupTenants`） |
| `gateway` | `url`、`workspaceRoot`、`backend: local`、`serviceActor`、`credentials`、`stallTimeoutMs`、`prices` 等 |
| `models.executor.model` | 执行模型名 |
| `models.drafter` / `attribution` | 可省；`baseUrl`、`tokenEnv`、`model`、`prices`、`stream`、`timeoutMs` |
| `models.verifier.different` | 必填，模型必须与执行模型不同；`same` 可省 |
| `scheduler` | `slots`、`interruptLimit`、`requireTwoPeople`、`checkTimeoutMs`、`modelTimeoutMs`、`sweepMs` |
| `webhooks.<名>` | `secretEnv`（值至少 16 字符）、`tenant`、`project` |
| `schedules[]` | `id`、`tenant`、`project`、`title`、`everyMinutes` 或 `daily` + `timeZone` |

密钥只写环境变量名（`*Env`）。production 模式下，用户标识是 `issuer|sub`，`owners` / `members` / `admins` 要按这个格式写。

## 需要的网关设置

| 网关侧 | 要求 |
|---|---|
| `PERIMETER_WORKSPACES` | 等于 `gateway.workspaceRoot`，且 TNA 与网关看到同一个文件系统 |
| `PERIMETER_MODEL` | 等于 `models.executor.model` |
| `PERIMETER_MODEL_GATEWAY_URL` / `PERIMETER_MODEL_PROXY_TOKEN` | 指向模型网关 |
| `PERIMETER_IDLE_TIMEOUT_MS` | 缺省 30 分钟。空闲回收保留工作区；回收后再续跑没有端到端测过 |

网关命令行目前没有开放下面两项，会直接限制 TNA：

- **会话上限 50（`maxSessions`）。** 一个任务的每个仓库占一个会话，验收或取消后才主动释放。未结束的任务超过约 50 个时，新的运行会失败，直到空闲回收腾出名额。
- **审批 120 秒过期（`approvalTimeoutMs`）。** 写敏感路径等需要人批的步骤，两分钟没人批就按拒绝处理：TNA 里的审批项变为撤回，任务继续往下走并可能照常提交审阅。

## 限制

- 判据命令在 TNA 主机的工作区里直接执行，没有隔离（`backend: local`）。production 网关要求 docker / kubectl 后端，这种组合没有验证过。
- 交付只支持推到本机的 `source` 仓库（`tna/<任务号>` 分支，不自动合并）。后续任务仍从 `source` 的默认分支开始。
- production 模式下网关审批需要每个审批人单独的 bearer，且从环境变量读取、不会轮换；过期需重启。没有凭据的人不能批步骤审批。这条路径没有对真实 IdP 测过。
- 单进程、单 SQLite 库，不支持水平扩展。
- 端到端测试用 mock 模型，没有验证过任何真实模型的产出质量。

## 测试

```bash
node --test tests/tna-server-config.test.ts
node --test tests/tna-e2e-loop.test.ts     # PRD §9 闭环，约 30 秒
node --test tests/tna-e2e-crash.test.ts    # kill -9 恢复与网关重启，约 20 秒
```
