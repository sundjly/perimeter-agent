/**
 * 命令表：每条接口都有一条命令，漏了测试会失败（tests/tna-cli-commands.test.ts）。
 * `<x>` 必填、`[x]` 选填、`<x...>` 吃掉余下的词；名字对应接口的路径参数、查询参数或请求体字段，
 * 没写成位置参数的字段一律可以用 `--字段名` 给，由接口自己的校验结构生成，不在这里重复。
 */
import { SERVER_EN } from "../../../web/tna/locale-en.js";
import "./locale-en.ts";

export interface Command {
	/** 空格分开的命令名 */
	name: string;
	args: { field: string; required: boolean; rest: boolean }[];
	/** `POST /tasks/:id/accept`；本机命令没有 */
	route?: string;
	help: string;
}
type Row = [usage: string, route: string, zh: string, en: string];

const DAILY: Row[] = [
	["delegate <text...>", "POST /messages", "交办一件事；在仓库目录里运行会自动认出项目", "Hand off a task; run it inside a repository and the project is picked for you"],
	["inbox", "GET /inbox", "现在需要你处理的事", "What needs you right now"],
	["tasks", "GET /tasks", "任务列表", "List tasks"],
	["show <id>", "GET /tasks/:id", "一个任务的现状：契约草案、进度、待决定的问题", "Where a task stands: draft contract, progress, open questions"],
	["confirm <id>", "POST /tasks/:id/confirm", "确认契约，开始执行；加 --step codex=写后端 --step claude=写前端 拆成几步分给不同的 agent，--assign s1=codex 改某个子任务由谁做，--rivals '[{\"agent\":\"codex\"}]' 让别的 agent 也各做一份", "Confirm the contract and start work; add --step codex=BACKEND --step claude=FRONTEND to split it between agents, --assign s1=codex to pick who does a subtask, or --rivals '[{\"agent\":\"codex\"}]' to have other agents do it too"],
	["decide <taskId> [option]", "POST /decisions/:taskId/:requestId/resolve", "回答 agent 的问题；选项从 1 数", "Answer the agent's question; options are numbered from 1"],
	["wait <id>", "", "等到这个任务需要你，或者结束；结果不好时退出码是 1", "Wait until a task needs you or ends; exits 1 if it went badly"],
	["review <id>", "GET /tasks/:id/card", "看审阅卡", "Read the review card"],
	["diff <id>", "GET /tasks/:id/artifacts/:artifactId", "看改动；不指定 --artifact-id 就输出全部补丁", "Read the changes; prints every patch unless --artifact-id is given"],
	["comment <id> <text...>", "POST /tasks/:id/comments", "留审阅意见", "Leave a review comment"],
	["changes <id> <summary...>", "POST /tasks/:id/request-changes", "要求返工", "Request changes"],
	["accept <id>", "POST /tasks/:id/accept", "验收；必看的区块要逐个看过", "Accept the work after going through every section that must be read"],
	["reject <id> <reason...>", "POST /tasks/:id/reject", "否决，不再继续", "Reject the work and stop"],
	["cancel <id> <reason...>", "POST /tasks/:id/cancel", "取消任务", "Cancel a task"],
	["watch [taskId]", "GET /stream", "实时输出变化；--json 时一行一条", "Follow changes live; one JSON object per line with --json"],
];

const GROUPS: Row[] = [
	["message undo <id>", "POST /messages/:id/undo", "撤回刚才的归类", "Undo how a message was filed"],
	["message reassign <id>", "POST /messages/:id/reassign", "把消息改归到别的任务，或另开一个", "Move a message to another task, or open a new one"],
	["batch accept", "POST /batch/accept", "一次验收多个低风险任务", "Accept several low-risk tasks at once"],
	["projects", "GET /projects", "项目与仓库", "Projects and repositories"],
	["cockpit", "GET /cockpit", "全局进度", "Progress across all work"],

	["task events <id>", "GET /tasks/:id/events", "事件日志", "Event log"],
	["task brief <id>", "GET /tasks/:id/brief", "交接简报", "Handover brief"],
	["task trace <id>", "GET /tasks/:id/trace", "执行轨迹；--format otlp 输出 OpenTelemetry", "Execution trace; --format otlp for OpenTelemetry"],
	["task workspace <id>", "GET /tasks/:id/workspace", "工作区在哪、怎么接手", "Where the workspace is and how to take over"],
	["task evidence <id> <evidenceId>", "GET /tasks/:id/evidence/:evidenceId", "取一份证据的原文或截图", "Fetch a piece of evidence or a screenshot"],
	["task option <id> <requestId> <option>", "GET /tasks/:id/decisions/:requestId/options/:option", "看某个选项的预览内容", "Read the preview attached to an option"],
	["task option-open <id> <requestId> <option>", "POST /tasks/:id/decisions/:requestId/options/:option/open", "取得某个选项的预览地址", "Get a preview address for an option"],
	["task redraft <id>", "POST /tasks/:id/redraft", "补充说明后重新起草契约", "Add background and draft the contract again"],
	["task retry <id> <reason...>", "POST /tasks/:id/retry", "失败后再试", "Try again after a failure"],
	["task takeover <id>", "POST /tasks/:id/takeover", "自己接手来做", "Take over and do it yourself"],
	["task submit <id> <summary...>", "POST /tasks/:id/submit", "接手后提交自己的成果", "Submit your own work after taking over"],
	["task handoff <id> <to> <note...>", "POST /tasks/:id/handoff", "把任务转给别人", "Hand a task to someone else"],
	["task merge <id> <into>", "POST /tasks/:id/merge", "并入另一个任务", "Merge into another task"],
	["task autonomy <id> <level> <reason...>", "POST /tasks/:id/autonomy", "调整自主等级", "Change the autonomy level"],
	["task executor <id> <reason...>", "POST /tasks/:id/executor", "换一个 agent 执行，例如 --executor '{\"agent\":\"codex\"}'", "Switch to another agent, e.g. --executor '{\"agent\":\"codex\"}'"],
	["task dismiss-finding <id> <evidenceId> <reason...>", "POST /tasks/:id/findings/dismiss", "验证意见说错了：标为误报，那条标准回到由你判断", "A verifier finding is wrong: mark it a false alarm and judge the criterion yourself"],
	["task flag-step <id> <stepId>", "POST /tasks/:id/steps/:stepId/flag", "这一步不该自动放行：记下来，并关掉这个项目的过滤 agent", "This step should not have been let through: record it and turn off the filter for the project"],
	["project filter <id>", "POST /projects/:id/step-filter", "过滤 agent 开关：--on 或 --no-on", "Filter agent switch: --on or --no-on"],
	["task defect <id> <description...>", "POST /tasks/:id/defects", "登记验收之后才发现的缺陷", "Record a defect found after acceptance"],
	["task spot-check <taskId>", "POST /spot-checks/:taskId", "给抽检下结论：--pass 或 --no-pass", "Conclude a spot check: --pass or --no-pass"],
	["comment-withdraw <id> <commentId>", "POST /tasks/:id/comments/:commentId/withdraw", "撤回审阅意见", "Withdraw a review comment"],
	["comment-remember <id> <commentId>", "POST /tasks/:id/comments/:commentId/remember", "把审阅意见记成项目记忆", "Turn a review comment into project memory"],

	["delivery retry <id>", "POST /tasks/:id/delivery/retry", "重试交付", "Retry delivery"],
	["delivery abandon <id> <repo> <reason...>", "POST /tasks/:id/delivery/abandon", "放弃交付", "Give up on delivery"],
	["release check <id> <repo>", "POST /tasks/:id/release/check", "发布前检查", "Run the pre-release checks"],
	["release confirm <id> <repo>", "POST /tasks/:id/release/confirm", "确认发布", "Confirm a release"],
	["release abandon <id> <repo> <reason...>", "POST /tasks/:id/release/abandon", "放弃发布", "Give up on a release"],
	["release resolve <id> <repo> <note...>", "POST /tasks/:id/release/resolve", "人工核实后登记结果：--released 或 --no-released", "Record what actually happened: --released or --no-released"],
	["preview status <id>", "GET /tasks/:id/preview", "活预览的状态与地址", "Live preview status and address"],
	["preview start <id>", "POST /tasks/:id/preview", "把送审的那一版跑起来", "Run the version under review"],
	["preview stop <id>", "POST /tasks/:id/preview/stop", "停掉活预览", "Stop the live preview"],

	["memory list", "GET /memories", "记忆列表；--q 搜索", "List memories; --q to search"],
	["memory add <namespace> <content...>", "POST /memories", "写一条记忆", "Write a memory"],
	["memory propose <namespace> <content...>", "POST /memories/propose", "提议一条，等负责人确认", "Propose a memory for the owner to confirm"],
	["memory confirm <id>", "POST /memories/:id/confirm", "确认待审的记忆", "Confirm a proposed memory"],
	["memory reject <id>", "POST /memories/:id/reject", "否决待审的记忆", "Reject a proposed memory"],
	["memory correct <id> <content...>", "POST /memories/:id/correct", "更正内容", "Correct the content"],
	["memory amend <id>", "POST /memories/:id/amend", "改可见范围、标签或有效期", "Change visibility, tags or expiry"],
	["memory stale <id>", "POST /memories/:id/stale", "标成过期", "Mark as out of date"],
	["memory delete <id>", "DELETE /memories/:id", "彻底删除，不可恢复", "Delete for good; cannot be undone"],
	["memory history <id>", "GET /memories/:id/history", "一条记忆的来历", "How a memory came to be"],
	["memory queue", "GET /memories/review-queue", "待审的记忆", "Memories waiting for review"],
	["memory batch", "POST /memories/batch", "一次处理多条待审记忆", "Handle several proposed memories at once"],
	["memory notices", "GET /memories/notices", "互相矛盾的记忆", "Memories that contradict each other"],
	["memory resolve <id>", "POST /memories/notices/:id/resolve", "处理一处矛盾", "Settle a contradiction"],
	["memory recall <id>", "POST /memories/:id/recall", "这条记忆原来就是错的：找出用过它的任务", "This memory was wrong: find the tasks that used it"],
	["recall show <id>", "GET /recalls/:id", "一条追回记录：哪些任务可能受影响", "A recall: which tasks may be affected"],
	["recall act <id> <taskId> <action>", "POST /recalls/:id", "给受影响的任务下结论：fine 仍然没问题，fix 开修复任务", "Settle an affected task: fine (still good) or fix (open a fix task)"],
	["memory export", "GET /memories/export", "导出自己的记忆", "Export your memories"],
	["context show <id>", "GET /manifests/:id", "某次执行带了哪些上下文", "What context a run was given"],
	["context open <id> <cite>", "GET /manifests/:id/open/:cite", "读清单里某个编号的全文", "Read one item of a manifest in full"],
	["context why <id> <memoryId>", "GET /manifests/:id/why/:memoryId", "为什么带上或没带某条", "Why an item was included or left out"],
	["context pin <id> <memoryId>", "POST /manifests/:id/pin", "固定带上：--on，取消：--no-on", "Always include with --on; undo with --no-on"],
	["context remove <id> <memoryId>", "POST /manifests/:id/remove", "从上下文里剔除", "Leave an item out of the context"],

	["import status <id>", "GET /projects/:id/import", "冷启动导入的进展", "Progress of the first import"],
	["import repos <id>", "POST /projects/:id/import/repos", "从仓库里读出约定", "Learn conventions from the repositories"],
	["import documents <id>", "POST /projects/:id/import/documents", "导入文档：--files-file 指向 JSON", "Import documents; point --files-file at a JSON file"],
	["import requirements <id>", "POST /projects/:id/import/requirements", "导入历史需求：--text-file 指向 CSV 或 JSON", "Import past requirements; point --text-file at a CSV or JSON file"],
	["template list <id>", "GET /projects/:id/templates", "契约模板", "Contract templates"],
	["template save <id> <taskType>", "POST /projects/:id/templates/:taskType", "写模板", "Write a template"],
	["template status <id> <taskType>", "POST /projects/:id/templates/:taskType/status", "启用或停用：--active、--no-active", "Turn on or off with --active or --no-active"],
	["template delete <id> <taskType>", "DELETE /projects/:id/templates/:taskType", "删除模板", "Delete a template"],
	["template from-task <id>", "POST /tasks/:id/template", "把一个任务的契约存成模板", "Save a task's contract as a template"],
	["template confirm <id>", "POST /template-proposals/:id/confirm", "采用提议的模板", "Adopt a proposed template"],
	["template dismiss <id>", "POST /template-proposals/:id/dismiss", "不采用提议的模板", "Dismiss a proposed template"],
	["skill list <id>", "GET /projects/:id/skills", "项目沉淀出的做法", "Know-how the project has built up"],
	["skill revise <id> <content...>", "POST /skills/:id/revise", "改写", "Rewrite"],
	["skill evaluate <id>", "POST /skills/:id/evaluate", "回放历史任务来评测", "Evaluate against past tasks"],
	["skill publish <id>", "POST /skills/:id/publish", "发布新版本", "Publish a new version"],
	["skill rollback <id>", "POST /skills/:id/rollback", "退回旧版本", "Go back to an earlier version"],
	["skill retire <id>", "POST /skills/:id/retire", "停用", "Retire"],
	["proposal list", "GET /proposals", "系统从重复的返工里总结出的改进提议", "Improvements suggested from repeated rework"],
	["proposal confirm <id>", "POST /proposals/:id/confirm", "采用提议", "Adopt a suggestion"],
	["proposal dismiss <id>", "POST /proposals/:id/dismiss", "忽略提议", "Dismiss a suggestion"],
	["policy show", "GET /routing-policy", "当前的上下文挑选策略", "The current context selection policy"],
	["policy compare", "POST /routing-policy/compare", "用历史任务对比一处改动", "Compare a change against past tasks"],
	["policy activate <note...>", "POST /routing-policy/activate", "启用改动", "Activate a change"],
	["policy rollback <note...>", "POST /routing-policy/rollback", "退回上一版", "Go back to the previous version"],
	["calibration mine", "GET /calibration", "我自己的审阅校准结果", "My own review calibration"],
	["calibration show <id>", "GET /projects/:id/calibration", "项目的校准结果", "Calibration results for a project"],
	["calibration set <id>", "POST /projects/:id/calibration", "定期校准的设置", "Configure regular calibration"],
	["calibration start <id>", "POST /projects/:id/calibration/start", "现在做一次校准", "Run a calibration now"],

	["grant list", "GET /grants", "已授予的自主权", "Autonomy that has been granted"],
	["grant set <repo> <taskType> <level>", "POST /grants", "授予自主权", "Grant autonomy"],
	["grant rollback <by> <reason...>", "POST /grants/rollback", "收回自主权", "Take autonomy back"],
	["metrics", "GET /metrics", "度量", "Metrics"],
	["metrics trend", "GET /metrics/trend", "按周趋势", "Weekly trend"],
	["observe", "GET /observability", "运行状况", "How things are running"],
	["observe integrity", "GET /observability/integrity", "核对事件日志有没有被改过", "Check that the event log has not been altered"],
	["baseline list", "GET /baselines", "使用 TNA 之前的基线", "Baselines from before TNA"],
	["baseline add <project>", "POST /baselines", "导入基线：--content-file 指向文件", "Import a baseline; point --content-file at the file"],
	["baseline lock <project> <version>", "POST /baselines/:project/:version/lock", "锁定基线", "Lock a baseline"],
	["size list", "GET /size-reviews", "待复核的需求规模", "Requirement sizes to double-check"],
	["size set <taskId> <size>", "POST /size-reviews/:taskId", "复核规模", "Double-check a size"],
	["billing", "GET /billing", "账单；--format csv 导出", "Billing; --format csv to export"],

	["me", "GET /me", "我是谁、能用哪些 agent", "Who I am and which agents I can use"],
	["focus get", "GET /me/focus", "免打扰设置", "Do-not-disturb settings"],
	["focus set", "POST /me/focus", "改免打扰设置", "Change do-not-disturb settings"],
	["prefs get", "GET /me/preferences", "界面偏好", "Interface preferences"],
	["prefs set", "POST /me/preferences", "改界面偏好", "Change interface preferences"],
	["attention <taskId> <surface> <ms>", "POST /attention", "补记花在一个任务上的时间", "Record time spent on a task"],
	["push status", "GET /push", "手机推送的状态", "Phone push status"],
	["push subscribe <endpoint>", "POST /push/subscriptions", "登记一台设备", "Register a device"],
	["push unsubscribe <endpoint>", "POST /push/unsubscribe", "取消一台设备", "Remove a device"],
	["push test", "POST /push/test", "给自己发一条测试推送", "Send yourself a test push"],

	["device pair", "POST /devices/pairings", "配对手机：在终端里显示二维码", "Pair a phone: shows a QR code in the terminal"],
	["device list", "GET /devices", "配对过的手机与设备", "Paired phones and other devices"],
	["device remove <id>", "POST /devices/:id/revoke", "移除一台设备，它马上就连不上了", "Remove a device; it loses access right away"],
	["remote", "GET /remote", "手机能不能连到这台电脑，用哪些地址", "Whether phones can reach this computer, and at which addresses"],
	["remote set <mode>", "POST /remote", "打开或关掉手机访问：network（同一网络）、relay（只经中转）、proxy（只走 --url 的反向代理）、off", "Turn phone access on or off: network (same network), relay (only through the relay), proxy (only through the reverse proxy at --url), or off"],
	["remote relay [url]", "POST /remote/relay", "人在外面时经这个中转连回来，内容端到端加密；不给地址就是不用了", "Reach this computer from anywhere through this relay, end-to-end encrypted; leave the address out to stop using it"],

	["token list", "GET /tokens", "访问令牌", "Access tokens"],
	["token create <name>", "POST /tokens", "建访问令牌；只显示一次", "Create an access token; shown only once"],
	["token revoke <id>", "POST /tokens/:id/revoke", "吊销访问令牌", "Revoke an access token"],
	["webhook list", "GET /admin/webhooks", "事件订阅", "Event subscriptions"],
	["webhook create <url>", "POST /admin/webhooks", "订阅事件；签名密钥只显示一次", "Subscribe to events; the signing secret is shown only once"],
	["webhook disable <id>", "POST /admin/webhooks/:id/disable", "停用订阅", "Disable a subscription"],
	["webhook deliveries", "GET /admin/deliveries", "投递记录", "Delivery log"],
	["webhook redeliver <id>", "POST /admin/deliveries/:id/redeliver", "重新投递", "Deliver again"],
	["integration list", "GET /integrations", "外部系统的连接状态", "Connections to other systems"],
	["integration retry <id>", "POST /integrations/:id/retry", "重试失败的同步", "Retry a failed sync"],
	["audit list", "GET /admin/audit", "管理审计", "Admin audit log"],
	["audit verify", "GET /admin/audit/verify", "核对审计日志有没有被改过", "Check that the audit log has not been altered"],
	["members", "GET /admin/members", "成员", "Members"],
	["export", "POST /admin/export", "导出整个租户；用 --out 写进文件", "Export the whole tenant; write it to a file with --out"],
	["openapi", "GET /openapi.json", "接口描述（OpenAPI 3.1）", "API description (OpenAPI 3.1)"],
];

const LOCAL: Row[] = [
	["start [dir]", "", "启动并打开浏览器；直接运行 tna 也一样", "Start and open the browser; same as plain tna"],
	["try", "", "先练一遍：示例仓库、照剧本走的 agent，不用登录也不用装别的，关掉就删", "Practice run: a sample repository and a scripted agent. Nothing to install or sign in to, and nothing is kept"],
	["check [dir]", "", "查一查「测试通过」靠不靠得住：agent 有没有改测试凑绿，哪些行没人看守。不启动服务、不用配置，只在副本里跑；--history 翻提交历史，--strict 没人看守的行也算问题，--base 和哪一版比，--command 测试命令，--seconds 花多久，--for-agent 输出给 agent 的话，--stats 看收工检查的统计（--days 天数），--demo 看一个例子；--ok \"为什么\" 认下列出的测试改动（要在终端里，会先问），--trust '路径:value' 以后同类换期望值不再问，--untrust 收回", "See whether passing tests mean anything: were tests bent to go green, and which lines is no test watching? No server or setup, and it only runs in a copy. --history to look through past commits, --strict to count unwatched lines too, --base to compare with, --command for the test command, --seconds to spend, --for-agent for text to hand to an agent, --stats for what the guard has seen (--days), --demo for an example. --ok \"why\" to approve the listed test changes (terminal only, asks first), --trust 'path:value' to stop asking about changed expected values there, --untrust to take that back"],
	["decided [dir]", "", "agent 说做完了，它替你定了什么？列出请求里没说、它自己拿了主意的几件事，每件附上改动前后真跑出来的结果，一次答完：回车都可以，写编号就是要改；定过的以后不再问，变了会告诉你。--asked 当时怎么说的，--base 和哪一版比，--model 换模型，--for-agent 让正在用的 agent 来问你，--keep、--change 直接答复", "Your agent says it's done. What did it decide for you? Lists what your request left open and it settled on its own, each with real before and after results. Answer once: Enter keeps everything, a number asks for a change. Settled things aren't asked again, and you hear about it if they change. --asked for what you asked, --base to compare with, --model to pick a model, --for-agent to let your agent ask you, --keep and --change to answer directly"],
	["tonight [dir]", "", "你不在的时候，几个没见过这个产品的人来用它，撞到的毛病当晚修好，再换一个人照走一遍；早上用 tna morning 看前后对比。只在副本里动手，不可逆的一律不做。--people 几个人（最多 3），--fixes 最多修几件，--usd 折算费用到多少就不再开新的，--model 换模型", "While you're away, people who have never seen this product use it. What gets in their way is fixed that night, and someone else walks the same route again. See before and after with tna morning. Works only in copies and never does anything irreversible. --people how many (up to 3), --fixes how many at most, --usd stop starting new work at this estimated cost, --model to pick a model"],
	["morning [dir]", "", "昨晚修好的一件件看：原来、现在，留或扔。留下的提交到单独的分支，扔掉的同类以后不再端上来", "Flip through what was fixed last night: before, after, keep or drop. Kept fixes are committed to their own branch; you won't be shown the kind you drop again"],
	["receipt [id]", "", "看最近一张（或指定的）检查收据；--md 贴进 PR，--json 原样", "Show the latest (or given) check receipt; --md to paste into a pull request, --json for the raw file"],
	["receipt verify [id]", "", "核对收据（编号或文件）：改过没有、覆不覆盖现在的内容；--rerun 在那棵树上重跑", "Verify a receipt (id or file): unedited, and does it cover what you have now? --rerun to run it again on that tree"],
	["guard", "", "装成 Claude Code 的收工钩子：它说做完时先查一遍，测试被动了手脚就退回去一次；--strict 没人看守的行也退，--ask 再把它替你定下的事列出来让你点一次，--no-prompts 不记你交代的话，--no-memory 开会话时不带 TNA 的记忆，--off 卸掉", "Run that check whenever Claude Code says it is done, and send it back once if tests were bent. --strict also sends back unwatched lines, --ask also has it list what it decided for you so you can answer once, --no-prompts keeps your prompts unrecorded, --no-memory leaves TNA memory out of new sessions, --off removes it"],
	["up [dir]", "", "在后台启动", "Start in the background"],
	["stop", "", "停止后台的 TNA；没做完的任务下次启动会接着做", "Stop the background TNA; unfinished tasks resume next time"],
	["restart", "", "重启后台的 TNA，让改过的配置生效", "Restart the background TNA to pick up configuration changes"],
	["status", "", "在不在运行、连的是哪里", "Whether it is running and where you are connected"],
	["link", "", "打印带登录信息的本机地址；等于密码，别发给别人", "Print this computer's sign-in link; treat it like a password"],
	["logs", "", "后台日志；--lines 指定行数", "Background log; --lines to choose how many"],
	["add [dir]", "", "只登记仓库，不启动", "Register a repository without starting"],
	["key [provider]", "", "存一把模型密钥，自带的 pi 就能干活；不写服务商就列出现状，--token - 从标准输入读，--remove 删掉", "Save a model API key so the built-in pi agent can work. Without a provider it lists what is set up; --token - reads the key from standard input, --remove deletes it"],
	["sandbox [mode]", "", "agent 隔离：on、off 或查看现状（Docker Sandboxes）", "Agent isolation: on, off, or show the current state (Docker Sandboxes)"],
	["doctor", "", "检查这台机器能不能用；--probe 真的问每个 agent 一句，--fix 把新装的加进配置", "Check this machine; --probe asks every agent a question, --fix adds newly installed ones"],
	["login <url>", "", "登录团队的 TNA；--token - 从标准输入读凭证", "Sign in to your team's TNA; --token - reads a credential from standard input"],
	["logout", "", "忘掉团队登录，回到本机", "Forget the team sign-in and go back to this machine"],
	["mcp", "", "让别的 agent 通过 MCP 委派", "Let other agents delegate through MCP"],
	["serve <file>", "", "按配置文件启动服务端（团队部署）", "Run the server from a configuration file (team deployment)"],
	["verify-export <file>", "", "离线校验一份导出", "Verify an export offline"],
	["relay deploy", "", "把中转放进你自己的 Cloudflare 账号（免费套餐就够），并让这台电脑用上它；--domain 用自己的域名", "Put a relay in your own Cloudflare account (the free plan is enough) and connect this computer to it; --domain to use your own domain"],
	["relay serve", "", "在自己的服务器上跑中转：--port、--host；登记口令放在环境变量 TNA_RELAY_KEY 里", "Run a relay on your own server: --port, --host; put the registration key in the TNA_RELAY_KEY environment variable"],
	["push-key", "", "生成手机推送用的私钥", "Generate a private key for phone push"],
	["help [command...]", "", "看帮助", "Show help"],
];

function parse([usage, route, zh, en]: Row): Command {
	SERVER_EN[zh] = en;
	const words = usage.split(" ");
	const first = words.findIndex((w) => /^[<[]/.test(w));
	return {
		name: words.slice(0, first < 0 ? undefined : first).join(" "), help: zh, ...(route ? { route } : {}),
		args: (first < 0 ? [] : words.slice(first)).map((w) => ({ field: w.replace(/[<>[\].]/g, ""), required: w.startsWith("<"), rest: w.includes("...") })),
	};
}
export const daily = DAILY.map(parse);
export const grouped = GROUPS.map(parse);
export const local = LOCAL.map(parse);
export const commands: readonly Command[] = [...local, ...daily, ...grouped];
/** 命令行自己会补上的：以当前版本为准，或按真实用时记 */
export const AUTOMATIC: ReadonlySet<string> = new Set(["expectedVersion", "draftHash", "tookMs", "attentionMs"]);
/** 换浏览器 cookie 用的（命令行里对应 login / logout）、只有配对过的设备自己能调的，以及会话开始钩子自己调的 */
export const BROWSER_ONLY: ReadonlySet<string> = new Set(["POST /session", "DELETE /session", "POST /session/cli", "POST /session/web", "POST /devices/push", "DELETE /devices/push", "POST /memories/session"]);

/** 最长的先认：`metrics trend` 不能当成 `metrics` 带了个参数 */
export function findCommand(words: readonly string[]): { command: Command; rest: string[] } | undefined {
	for (let n = Math.min(3, words.length); n > 0; n--) {
		const command = commands.find((c) => c.name === words.slice(0, n).join(" "));
		if (command) return { command, rest: words.slice(n) };
	}
	return undefined;
}
export const inGroup = (group: string): Command[] => commands.filter((c) => c.name.startsWith(`${group} `));
