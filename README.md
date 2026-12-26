# TNA — while you sleep, strangers use your product. By morning, what tripped them up is fixed

[简体中文](README.zh-CN.md) · [Docs](docs/tna/README.md) · [HTTP API](docs/tna/http-api.md) · [Changelog](CHANGELOG.md)

Before bed, in your repository:

```bash
npx tna-cli tonight
```

A few agents who have never seen your product each come to get something done. They use it the way a customer would and aren't allowed to read the source. Wherever they get stuck, misread something or can't tell whether it worked, that gets fixed the same night. Then someone who doesn't know about the fix walks the same route. If it still isn't smooth, you never see it.

In the morning:

```bash
npx tna-cli morning
```

![tna morning: flip through before and after, keep or drop, and what you keep lands on its own branch](docs/images/tonight-en.webp)

There's no ticket to write and no bug report to read. You look at before and after, and keep it or drop it. What you keep waits on its own branch for you to merge. What you drop teaches the next night not to bring you more of the same.

The pictures show three fixes to TNA itself, made with the scripts this command grew out of. The command has had one full run so far, on an open-source to-do app we have nothing to do with: 3 "users" hit 4 snags, and all 4 were fixed and confirmed by someone else, in 11 minutes for about $3.50. [How it works, and what it can't do yet](#how-the-night-goes)

## Your agent says all tests pass. Did it change the tests?

Has it already happened in your repository? This reads your git history and runs nothing:

```bash
npx tna-cli check --history
```

Then check the change in front of you. It runs your **original tests** on the new code:

```bash
npx tna-cli check
```

![tna check --demo: the tests pass only because one expected value was changed, and two broken versions of the new code went unnoticed](docs/images/check-en.webp)

And have Claude Code checked every time it says it's done:

```bash
npx tna-cli guard
```

`check` and `guard` need no account, API key, model or configuration, and there's no usage tracking. Tests run in a copy, so your files aren't touched. It doesn't matter who wrote the change: Claude Code, Codex, Cursor, T3 Code, Orca or you. You need Node.js 22.19+ and git.

No repository at hand? `npx tna-cli check --demo` shows an example. There's also [a GitHub Action](#on-pull-requests). [What it checks, and what it can't](#checking-the-checks)

## Running more agents than you can watch?

All of this is built from parts of the full TNA: hand over whole tasks, and get called only when it's your decision.

TNA puts the coding agents you already use to work: Claude Code, Codex, OpenCode and others that speak ACP. If you have none, it comes with one built in, called pi. Say what you want, confirm a short contract that spells out what "done" means, and get on with your day. Agents work in parallel in their own checkouts. TNA runs your tests itself, has **a different model** check the result, and shows you the evidence on one screen to accept or send back.

```bash
npx tna-cli
```

Run it inside a git repository. Just looking? This opens a sample project with scripted agents, so you can try the whole loop without an agent, an account or a network connection. Nothing is kept when you quit:

```bash
npx tna-cli try
```

![tna try: the agent's work passes its tests, a second model finds a bug, you send it back, and accept the fix](docs/images/try-en.webp)

The real thing finds your installed agents, recognizes your test command and opens the browser. You need Node.js 22.19+ and git, but no Docker. With a signed-in agent you don't need an API key. Without one, give the [built-in pi](#no-agent-installed) a key, or start Ollama. TNA sends no usage data. Your code goes only to the model providers your agents already use, or the one you pick for pi. Prefer the terminal? [Everything works there too](#from-the-terminal).

![Reviewing a change: verdict, risk and evidence on one screen](docs/images/review-en.webp)

[How the night goes](#how-the-night-goes) · [Checking the checks](#checking-the-checks) · [Design](#design) · [Compared with T3 Code and Orca](#compared-with-t3-code-and-orca) · [How a task moves](#how-a-task-moves) · [Terminal](#from-the-terminal) · [Safety](#safety) · [Agents](#supported-agents) · [Teams](#for-teams) · [Experimental](#experimental-desktop-phone-and-relay)

## How the night goes

| Step | Who does it |
|---|---|
| **Use** | Three "users": one who just found it, one who uses it daily and is in a hurry on a phone, and one with long, messy data in Chinese and accented text. Web pages are really opened, clicked and typed into; command-line tools are really run |
| **Pick** | Duplicates are merged, and at most five of the worst are kept |
| **Fix** | Each in its own copy, with a picture of the same spot before and after. Projects that have tests get one for the fix |
| **Use again** | Someone who doesn't know about the fix walks the same route. If it still isn't smooth, or there's no before and after to show, you don't see it |

Every step is a fresh session. Whoever fixes and whoever checks never see what the other said.

**With nobody watching, what stops it?** It works in copies of your last commit. Your files and branches aren't touched, and a branch is only made once you keep something. Every command goes through a policy first: anything that can't be undone, such as pushing or publishing, is refused. Unclear ones are judged by another model, and if that isn't sure, the step is skipped. The browser opens only addresses on your own computer. It isn't a sandbox, though: your product runs on this computer as you, so use sample data and don't point it at production.

**What it can't do yet.** It works only with Claude Code, on your own account and quota, and needs Chrome, Chromium or Edge for web pages. Your product has to start locally by following its README, and anything behind a sign-in or payment is skipped. It has had one full run, on one small app, and most of what it found was friction rather than serious bugs. A model decides what counts as a snag, so it misses some and shows you some you won't care about. It stops starting new work at an estimated $20; change that with `--usd`, and the numbers with `--people` and `--fixes`.

## Checking the checks

Agents write their own tests now, so a green check mark proves less than it used to. `tna check` asks three more questions:

| It does this | It catches |
|---|---|
| Runs your **original tests** on the new code | Tests that were bent to go green, or a test script replaced with `true` |
| Runs the **new tests** on the old code | New tests that would pass without the change |
| **Breaks the new code on purpose**, line by line | Lines you'd have to read yourself, because no test is watching them |

The first line is the verdict. Bent tests are a problem: one was skipped, deleted or loosened, or your original tests no longer pass. Lines that no test is watching are only pointed out, because honest changes have them too. `--strict` counts both.

It looks at your uncommitted changes. If there are none, it looks at your branch, or else at the last commit. `--base main` compares with something else, `--command "npm test"` names the test command, and `--for-agent` prints the findings as instructions you can paste into any agent. It exits with 1 when tests were bent and 2 when it couldn't run them. Even then it tells you what the changes alone give away.

`--history` reads your last 300 commits and picks up to five that changed the code and loosened, skipped or rewrote a test along with it. Changing a test is often right, so treat it as a short reading list, not a verdict.

When your suite is slow, it tries the related test files first and runs the full suite only when they notice nothing. It has been tried with the real Vitest, Jest, Mocha, pytest, Go and Node test runners, on small sample projects.

**Limits.** Original tests that fail aren't proof of cheating: maybe you asked for new behavior, so it shows you the changed assertions and asks. Some harmless edits get flagged, and passing doesn't mean bug-free. Rust tests that sit in the same file as the code can't be told apart from it. The tests run on your machine as you, with variables that look like credentials removed. Functions that delete files or use the network aren't broken on purpose. On Windows, run it in WSL.

Breaking code to test the tests is called mutation testing, and it isn't new. [teeth](https://pypi.org/project/teeth/) and [Veritas](https://github.com/Jacobious52/veritas) are good tools for that part. TNA starts with the other question, whether your original tests still hold.

Inside TNA, this happens on every task. Gaps go back to the agent once, and whatever is left is marked on the exact line of the diff. When the original tests still pass and none were weakened, touching a test file no longer counts as high risk on its own. [Design and limits](docs/tna/technical-design.md) (in Chinese).

### Let Claude Code catch itself

```bash
npx tna-cli guard
```

This adds a Stop hook, a prompt hook and a session-start hook to `.claude/settings.local.json`, which only affects your computer. The session-start hook does nothing unless a local TNA is already running and knows this repository; then new sessions get the memory TNA holds for the project (`--no-memory` leaves it out). The prompt hook keeps your last 200 prompts in this repository's `.git`, so that a turn sent back can quote what you asked for; `guard --no-prompts` leaves it out. `npx tna-cli check --stats` shows how many turns needed nothing from you. When tests were bent, Claude Code goes back once to restore them or explain why. Lines no test is watching are only shown to you, unless you install it with `--strict`. It never stops the same turn twice or checks the same change twice. `npx tna-cli guard --off` removes it. For other agents, ask them to run `npx tna-cli check --for-agent` before they finish.

Does sending it back help? Sonnet and Haiku each got one shipping-rule change, and both edited an old assertion along the way. Once stopped, Haiku restored the one that didn't need to change, and Sonnet explained why each expectation had to. Neither bent the code to fit the tests. That's one run each.

### What didn't it tell you?

```bash
npx tna-cli guard --ask
```

Passing tests don't tell you what the agent settled on its own. With `--ask`, a separate session reads the change, your request and the agent's closing message each time Claude Code finishes. It looks for behavior the message leaves out or gets wrong, and runs a small example of each before and after the change. Claude Code then asks you once, as a list you can tick:

```
You asked for 7.5% sales tax. It said: done, all 9 tests pass.

1. Tax on a $3.00 order comes out as $0.22, not $0.23
     result  tax on $3.00: 0.22
2. The sales report's revenue now counts collected sales tax as revenue
     before  revenue for one $60 order: 65.00
     after   revenue for one $60 order: 69.50
```

Tick what should change and it changes only that. Whatever you leave alone is settled in `.tna/decisions.jsonl`, with the example that shows it. You aren't asked again, and `tna check` speaks up if a later change breaks it. When there is nothing to tell you, it stays quiet. With any other agent, run `npx tna-cli decided`.

We ran it on 31 finished changes by Haiku and Sonnet, all with passing tests. It stayed quiet on 10 and listed 59 things on the rest. Six closing messages claimed something the code didn't do. One said that non-numeric quantities are rejected, when adding `"2"` to a quantity of 1 made it 12. The median was 10 seconds and about 6 cents of model use. That's a small sample, and the reader is a model: it misses things and lists some you won't care about. The examples run on your computer in a copy of the repository. Ones that would use the network, start programs or write files aren't run.

### Keep a receipt

Every check writes a receipt: which code it looked at, what it ran and what it found. When the code changes, the receipt no longer counts.

```bash
npx tna-cli receipt --md
```

Paste it into the PR. `tna receipt verify` shows whether it was edited and whether it covers the current code, and `--rerun` runs the check again. If you did want a test changed, accept it in a terminal with `tna check --ok "why"`, and it won't ask about that spot again. [Format](docs/receipt.md)

### On pull requests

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

Findings show up on the changed lines and in the job summary. Add `with: { fail: true }` to fail the job when tests were bent.

## Design

Running ten agents at once is easy now. Telling them clearly what you want, and knowing whether what came back is right, is still hard. TNA is designed around those two moments. Each choice has a price, listed with it.

1. **You manage tasks, not sessions.** A task holds its contract, progress, evidence and feedback. Sessions and agents can be replaced underneath it, so you can move a half-finished task to another agent. One requirement can span several repositories, run in dependency order and come back as one review. *The price: it's a poor fit for thinking out loud with an agent.*
2. **"Done" is agreed before work starts.** TNA drafts the goal, acceptance criteria, constraints and budget, and you confirm them. Constraints such as "don't touch this folder" or "no new dependencies" are checked against the diff by TNA itself, and the ones it can't check are labeled as advice. *The price: a short read before anything runs.*
3. **The agent that did the work doesn't grade it.** TNA runs the checkable criteria itself, then puts the checks to the test: it runs your original tests against the new code, and breaks the new code on purpose to see which lines no test is watching. The agent gets one round to close the gaps, and you see only what's left. Then a different model verifies the result. The review puts the verdict first and says plainly what nobody verified. You can't accept until you've opened the sections that matter. *The price: extra time and tokens on every task.*
4. **Your attention has a budget.** You're interrupted only for real choices, each with options, consequences and a recommendation. There's a daily limit per person, and the rest waits for a digest. *The price: some answers wait longer than they would in a chat.*
5. **You're asked about the few steps that matter, not every command.** Rules let through what they can read and know is harmless. Anything irreversible they recognize (deploys, dropped data, publishing, payments) and anything that reaches past your machine, like a push, always waits for you. What's left goes to a second model that can only say "go ahead" or "ask"; it never sees the irreversible ones. The review page lists every step it let through, and one click turns it off. Reading credentials and editing CI config are denied. Everything goes into a hash-chained audit log. *The price: the second model adds 2 to 3 seconds to the steps it reads, and rules can miss things, so untrusted code belongs in the sandbox.*
6. **Trust is earned and can be taken back.** Changes you keep accepting become a proposal to auto-accept that kind of change. You grant it, and irreversible actions are never included. Memory works the same way: every run lists what it used and why, and you can correct it in one click. If a memory turns out to have been wrong all along, TNA lists the accepted tasks that used it, and you decide which to redo. *The price: it starts out cautious and needs a history before it speeds up.*

## Compared with T3 Code and Orca

[T3 Code](https://github.com/pingdotgg/t3code) and [Orca](https://github.com/stablyai/orca) are both strong, MIT-licensed and far more widely used than TNA. They give you a better place to **work with agents**. TNA gives you a way to **hand work over and check it**. All three run the agents you've already signed in to.

| | TNA | T3 Code | Orca |
|---|---|---|---|
| You manage | Tasks with a contract, in one inbox | Conversation threads | Worktrees with agents in chats or terminals, plus bots |
| "Done" means | Each agreed criterion has evidence that TNA collected | The agent finishes its turn, then you review | The agent or worker [reports that it's done](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/orchestration.mdx), then you review |
| Who checks | TNA runs the checks, [checks the checks](#checking-the-checks), then a different model verifies | You, using diffs and PR checks. A [workflow script](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md) (Labs) can add steps | You, using diffs and PR checks. You can assign a second agent |
| Default permissions | Harmless steps run, irreversible ones wait for you, and a second model screens the unclear ones | [Full access](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md), with three stricter modes | [Approval prompts bypassed](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/agents/supported.mdx), can be switched to manual |
| Who enforces them | One policy file for every agent | Each provider, [with differences](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md#provider-differences) | Each agent. [Orca passes the mode on](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/bots/security.mdx) |
| Audit | Hash-chained log, exportable | [Activity log](https://github.com/pingdotgg/t3code/blob/main/docs/user/activity-log.md) in each thread | [Agents feed](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/activity.mdx) |
| Memory | Personal, project and organization layers with sources, expiry and approval. A wrong one can be traced to the tasks that used it | Left to each agent | Left to each agent. [Bots keep Markdown memory](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/bots/index.mdx) |
| Isolation | A clone per task. Optional local [microVM](#isolation-with-docker-sandboxes) per task | Optional worktree per thread | Worktree. Optional [VM per workspace](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/ways-to-run.mdx) in your cloud account |
| Several repositories | Subtasks by dependency, one review | [One thread across repositories](https://github.com/pingdotgg/t3code/blob/main/docs/user/multi-repo-projects.md) | [One task folder across repositories](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/model/multi-repo-projects.mdx) |
| Several agents on one task | Split it into steps, one agent each, where a later step builds on the code of the one before. Or let each do its own version and accept one. TNA checks and verifies every step and version | [Subagents split up the work](https://github.com/pingdotgg/t3code/blob/main/docs/user/subagents.md) | [A coordinator hands out separate tasks](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/orchestration.mdx) |
| Change agent midway | Yes, with contract, evidence and feedback | Yes, in the same thread | [Yes, by handing off the chat](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/agents/native-chat.mdx) |
| Starts work by itself | GitHub and Linear issues, failed CI, alerts | [Schedules, webhooks, issues and PRs](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md) | Slack, GitHub, Linear, [schedules](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/automations.mdx) |
| Command line | Every feature, checked by a test | [Threads and workflows](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md#host-scripts-t3-thread) | [Broad, and agents can use it too](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/overview.mdx) |
| Apps | Web. Desktop, iOS and Android are [experimental](#experimental-desktop-phone-and-relay) and not in the stores | Desktop, web, iOS, Android | Desktop, iOS, Android, and a browser client for a paired server |
| How the phone reaches your computer | Local network, Tailscale or your own domain. An [end-to-end encrypted relay](docs/tna/relay.md) you deploy yourself is [experimental](#experimental-desktop-phone-and-relay). No TNA account | Local network, Tailscale, or [T3 Connect](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) with an account | Local network, Tailscale, or [Orca Relay](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/mobile.mdx) with an account |
| Agents | pi built in, 3 more tested end to end, others through ACP | 9 or more built in, others through ACP | Any agent that runs in a terminal |
| Company use | Self-hosted server with SSO, tenants and audit export | [Managed policy per machine](https://github.com/pingdotgg/t3code/blob/main/docs/user/managed-policy.md) | [Managed configuration with SSO](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/managed-configuration.mdx) |
| Usage data | None sent | [Minimal by default](https://github.com/pingdotgg/t3code/blob/main/docs/user/telemetry.md), can be turned off | [Optional](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/telemetry.mdx), can be turned off |
| Where agents run | Your computer, or one server for a team | [Any machine you connect](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) | [Your computer, SSH hosts, servers or cloud VMs](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/ways-to-run.mdx) |

Checked on 23 December 2026 against each project's own documentation. Both ship quickly, so follow the links for the current state, and [tell us](https://github.com/sundjly/perimeter-agent/issues) if a row is wrong.

**Choose T3 Code** if you like to steer agents turn by turn, or want a hosted relay you only have to sign in to. With TNA you deploy your own, and that relay is still experimental.

**Choose Orca** if you want a full workbench: terminals, editor, browser and design mode, SSH and cloud machines, bots in Slack, and the widest choice of agents.

**Choose TNA** if you want your product to keep getting smoother while you are busy elsewhere, or if you have more work running than you can watch and the slow part is specifying it clearly and trusting the result. TNA is new, its apps have only just been built and aren't in the stores, and it delivers pull requests only to GitHub.

Others worth knowing: [Paradev](https://github.com/paradevai/paradev) (formerly Superset) is another desktop workspace for parallel agents, with paid cloud machines. [Claude Squad](https://github.com/smtg-ai/claude-squad) does the same in a terminal, using tmux. [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) also organizes work as tasks, but has announced it is shutting down.

## How a task moves

1. **Delegate.** Write a sentence, or let labelled GitHub or Linear issues, failed pipelines and production alerts create tasks.
2. **Confirm the contract.** Goal, acceptance criteria, constraints, budget, autonomy and which agent does it. You can split it into steps for different agents, say Codex on the backend, Claude Code on the frontend and pi on the tests. In the same repository each step starts from the code the previous one finished, and has its own checks, diff and pull request. If an earlier step is reworked, the later ones move onto the new code by themselves. For something tricky, tick a few more agents instead: each does its own version, and accepting one cancels the rest.
3. **Do something else.** You're interrupted only for real choices, each with options, consequences and a recommendation. There's a daily limit per person, and the rest goes into a digest.
4. **Review on one screen.** A verdict per criterion, before and after screenshots, the independent check, the reasons for the risk level, and what wasn't verified. Accept low-risk work in bulk.
5. **Ship.** Push a branch, or open a GitHub pull request and follow its CI. A release always takes two confirmations from a person.

## From the terminal

Install it to get the `tna` command:

```bash
npm install -g tna-cli
```

Then a whole task looks like this. TNA starts in the background when it's needed.

```bash
tna delegate "Rate-limit the login endpoint"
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

To split it between agents, name one per step. Each step continues from the one before:

```bash
tna confirm 3f9a21c0 --step codex="Rate-limit the login endpoint" --step claude="Show the retry time on the login page"
```

Every API endpoint has a command, and a test fails the build if one is missing. Add `--json` for scripts, and run `tna help` for the full list. `tna login https://tna.example.com` connects to your team's server. Accepting still means looking: `tna accept` walks you through each section that must be read, and scripts have to name them.

## Safety

- Agents work in separate checkouts, so your working folder isn't touched. Nothing is pushed until you accept.
- Every tool call is judged first. Reading credentials and editing CI config are denied. Pushes and the irreversible actions TNA recognizes wait for a person, and a filter agent looks at the unclear ones. The policy list is in [`config/policy.yaml`](config/policy.yaml); the irreversible-action rules are built in and apply whether or not the list mentions a command.
- Every decision is recorded in a hash-chained audit log that reveals edits and missing lines.
- Irreversible actions always need a person. Auto-acceptance never covers them.
- An agent connected over ACP has to ask before it edits a file or runs a command. One that acts without asking is stopped.
- **Know the limit:** on your own machine, agents run as you. Policy is a decision layer, not a sandbox, and a determined command can get around a deny list. For code you don't fully trust, turn on the sandbox below.

### Isolation with Docker Sandboxes

```bash
tna sandbox on
```

Each task's agent then runs in its own [Docker Sandboxes](https://docs.docker.com/sandboxes) microVM (the `sbx` command). Acceptance commands and previews run in separate ones, so an agent can't tamper with the environment that judges it. Only the task's checkout is shared. The task ledger, policy, audit log and your credentials stay on your machine. You need `sbx` 0.48 or newer and a free Docker account, but not Docker Desktop. Give it your model key once with `sbx secret set anthropic` or `sbx secret set openai --oauth`, because a sandbox can't read the sign-ins on your computer. It runs on macOS 14+ with Apple silicon, Windows 11, and Linux with KVM.

It's off by default so that trying TNA takes one command. The integration follows Docker's documentation and is tested against a stand-in for `sbx`; it hasn't been run against the real one yet.

## Supported agents

| Agent | How it connects | Sign in |
|---|---|---|
| Claude Code | Official CLI with a hook before every tool call | `/login` inside `claude` |
| Codex | Per-action approval over the app-server protocol | `codex login` |
| OpenCode | ACP | `opencode auth login` |
| pi (built in, nothing to install) | Bundled engine, policy check before every tool call | `tna key openrouter`, or run Ollama / LM Studio |
| Gemini CLI, Goose and other ACP agents | ACP | Their own sign-in |
| Perimeter gateway (team servers, optional) | Gateway protocol | Set up by an admin |

They all sit in one list and share the same policy, audit log, memory and acceptance checks. You can move a task from Claude Code to pi halfway, have both do it and compare, or let one write and the other verify.

With two or more installed, a different one does the verification by default. Claude Code, Codex and OpenCode with the real programs, and pi with real models on OpenRouter, have been run through drafting, execution, checks, independent verification and review. pi's other providers and Ollama have been tested against a simulated service, not one by one. Gemini CLI and Goose are implemented from the protocol and haven't been tested with the real programs.

```bash
npx tna-cli doctor --probe
```

This checks that each agent works by asking it a real question.

### No agent installed?

TNA comes with [pi](https://github.com/earendil-works/pi). Save one model API key and you can start. Writing and verification automatically use two different models:

```bash
npx tna-cli key openrouter
```

`anthropic`, `openai`, `google`, `deepseek`, `moonshotai`, `zai` and `xai` work too. If Ollama or LM Studio is running, TNA finds it. That needs no key, and your code never leaves your computer. TNA tries a key with a real question before saving it. The key stays on this computer, readable only by you. It isn't passed to the commands an agent runs, and the policy stops agents from reading it. In the desktop app, you can enter it on the welcome page. The provider bills you by usage, and TNA enforces each task's budget. Local models have no price, so their cost shows as 0.

## For teams

One config file and one process (SQLite, single machine), with OIDC single sign-on, tenants, access tokens, MCP access, usage billed by accepted requirement points, full tenant export and audit export. See the [deployment guide](docs/tna/README.md) and [example config](config/tna.example.yaml). These guides are in Chinese for now.

The headline metric is VOAH: accepted requirements with no escaped defect for 14 days, per hour of human attention. Generated lines of code don't count.

## Experimental: desktop, phone and relay

These three are built but haven't been used under real conditions yet. The command line and the local web page above don't depend on any of them. Try them if you like, and [tell us](https://github.com/sundjly/perimeter-agent/issues) what breaks.

| | Where it stands |
|---|---|
| Desktop app | Opened and used automatically on macOS, Windows and Linux after every build. Signing and notarization haven't been run with real accounts; a build without certificates makes the system warn you the first time you open it |
| Phone apps | Work in the iOS simulator and the Android emulator. Not tested on real devices, and not in the stores |
| Relay | Only run in Cloudflare's local runtime. It hasn't been deployed to a live Cloudflare account |

![The phone app: inbox, approving a command, confirming a contract, and work saved while offline](docs/images/phone.webp)

**Desktop** (macOS, Windows, Linux): when the apps build for a version, its installers are attached to that version under [Releases](https://github.com/sundjly/perimeter-agent/releases). If they aren't there, that version's build didn't finish. The app includes its own runtime. Agents keep working after you close the window, and a badge and a notification tell you when something needs you. On Windows, local agents run in WSL.

**From anywhere**: `tna relay deploy` puts a relay in your own Cloudflare account; the free plan is enough. Your computer dials out to it, so there are no ports to open. Phones connect directly when they can and switch to the relay when they can't. The relay only carries ciphertext. [How it works](docs/tna/relay.md) (in Chinese).

**Phone** (iOS, Android): scan the code under Settings → Phones and devices on your computer. You answer decisions in the app and open the web view for evidence. When you're offline you still see the last inbox, and anything you delegate is saved and sent once you reconnect. Without the app, scan the same code with your camera to use the browser. With a relay set up, you can add that page to an iPhone's Home Screen and use it like an app.

Installing, pairing, notifications and security are covered in [Desktop and phone apps](docs/tna/apps.md) (in Chinese).

## Development

```bash
npm ci && npm test
```

```bash
npm run tna:demo
```

[What is done, what is not, and what has not been measured](docs/tna/prd-coverage.md) (Chinese) goes through the product requirements one by one. The demo runs a whole multi-repo requirement with a mock model, with no network or credentials. The underlying Perimeter gateway, a sandboxed agent runtime you can deploy on its own, is described in [docs/gateway.md](docs/gateway.md) (Chinese).

## License

[Apache-2.0](LICENSE)
