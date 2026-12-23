# TNA — hand work to coding agents, get called only when it's your decision

[简体中文](README.zh-CN.md) · [Docs](docs/tna/README.md) · [HTTP API](docs/tna/http-api.md) · [Changelog](CHANGELOG.md)

TNA puts the coding agents you already use to work: Claude Code, Codex, OpenCode and anything else that speaks ACP. Say what you want, confirm a short contract that spells out what "done" means, and get on with your day. Agents work in parallel in their own checkouts. TNA runs your tests itself, has **a different model** check the result, and shows you the evidence on one screen to accept or send back.

```bash
npx tna-cli
```

Run it inside a git repository. It finds your installed agents, recognizes your test command and opens the browser. No API key, no Docker, nothing uploaded. Prefer the terminal? [Everything works there too](#from-the-terminal). Needs Node.js 22.19+ and git.

![Reviewing a change: verdict, risk and evidence on one screen](docs/images/review-en.webp)

## How it differs from a chat window for agents

Tools like [T3 Code](https://github.com/pingdotgg/t3code) move terminal agent sessions into a nicer interface, and you still follow each thread. TNA changes the unit of work **from a session to a task**.

| | Session UIs (T3 Code and similar) | TNA |
|---|---|---|
| What you manage | Many conversation threads | One inbox with only what needs a decision or a review |
| What "done" means | The agent says so | Acceptance criteria agreed up front. TNA runs the checkable ones itself |
| Who checks | You read the diff | TNA runs checks → a different model verifies → risk grading decides what you need to look at |
| Permissions | Each agent's own settings | One policy for every agent. Every tool call is decided first and logged in a hash-chained audit, and sensitive changes wait for you |
| Background knowledge | Explained again in every session | Layered memory. See what each run used and why, and correct it in one click |
| Multi-repo work | Several threads you reconcile yourself | One requirement split into subtasks per repo, run by dependency, reviewed once |
| Switching agents | Start a new session | Hand the same task to another agent mid-way, with its contract, progress and feedback |
| Automation | Mostly through the interface | Every feature is also a command with `--json` output, plus HTTP and MCP |
| Isolation | Set up a container or remote machine yourself | `tna sandbox on` puts each agent in its own Docker Sandboxes microVM. Contract, policy and audit stay outside |
| Over time | — | Changes you keep accepting become proposals for auto-acceptance. You grant them and can revoke them any time |
| Where it runs | Your computer | Your computer, or self-hosted for a team with SSO, tenants and audit export |

If you want to pair with an agent and watch every step, a session UI fits better. T3 Code also has native desktop and mobile apps, while TNA is a web app you can install. TNA is for people juggling many things at once, whose bottleneck is delegating clearly and checking results.

## How a task moves

1. **Delegate.** Write a sentence, or let labelled GitHub or Linear issues, failed pipelines and production alerts create tasks.
2. **Confirm the contract.** Goal, acceptance criteria, constraints, budget, autonomy and which agent does it.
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

Every API endpoint has a command, and a test fails the build if one is missing. Add `--json` for scripts, and run `tna help` for the full list. `tna login https://tna.example.com` connects to your team's server. Accepting still means looking: `tna accept` walks you through each section that must be read, and scripts have to name them.

## Safety

- Agents work in separate checkouts, so your working folder isn't touched. Nothing is pushed until you accept.
- Every tool call goes through policy first. Reading credentials, editing CI config, pushing and dangerous commands are denied or wait for a person. The rules are in [`config/policy.yaml`](config/policy.yaml).
- Every call is recorded in a hash-chained audit log that reveals edits and missing lines.
- Irreversible actions always need a person. Auto-acceptance never covers them.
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
| Gemini CLI, Goose and other ACP agents | ACP | Their own sign-in |

With two or more installed, a different one does the verification by default. Claude Code, Codex and OpenCode have been run for real through drafting, execution, checks, independent verification and review. Gemini CLI and Goose are implemented from the protocol and haven't been tested with the real programs.

```bash
npx tna-cli doctor --probe
```

This checks that each agent works by asking it a real question.

## For teams

One config file and one process (SQLite, single machine), with OIDC single sign-on, tenants, access tokens, MCP access, usage billed by accepted requirement points, full tenant export and audit export. See the [deployment guide](docs/tna/README.md) and [example config](config/tna.example.yaml). These guides are in Chinese for now.

The headline metric is VOAH: accepted requirements with no escaped defect for 14 days, per hour of human attention. Generated lines of code don't count.

## Development

```bash
npm ci && npm test
```

```bash
npm run tna:demo
```

The demo runs a whole multi-repo requirement with a mock model, with no network or credentials. The underlying Perimeter gateway, a sandboxed agent runtime you can deploy on its own, is described in [docs/gateway.md](docs/gateway.md) (Chinese).

## License

[Apache-2.0](LICENSE)
