# TNA receipt, format v1

[中文](receipt.zh.md)

A receipt records one check of a change: what exactly was checked, and what that run showed. It is one JSON file, tied to no tool. `tna check` writes one each time it produces a result.

```json
{
  "format": "tna-receipt", "v": 1,
  "id": "<sha256, 64 hex>",
  "prev": "<id of the previous receipt in this checkout, or null>",
  "at": "2026-01-02T03:04:05.000Z",
  "tool": { "name": "tna", "version": "1.0.0" },
  "subject": { "base": "<commit id>", "tree": "<git tree id>" },
  "claims": [
    { "what": "tests pass", "command": "npm test", "result": "proven" },
    { "what": "no test was skipped, deleted or loosened", "result": "disproven", "at": [{ "file": "test/a.test.js", "line": 3 }] }
  ],
  "approved": [{ "finding": "<sha256>", "by": "name", "at": "<time>", "why": "reason" }],
  "verdict": "ok | unwatched | bent | not_run"
}
```

| Field | Meaning |
|---|---|
| `subject.tree` | The git tree of exactly what was checked: committed, uncommitted and untracked files. Ignored files (installed dependencies) and uncommitted changes inside submodules are not in it |
| `subject.base` | The commit the change was compared with |
| `claims[].result` | `proven`, `disproven` or `unproven`. Something that was not run is never `proven`. If files changed while the run was starting, run-based claims are `unproven` |
| `claims[].command` | Shell commands, one per line, each run on its own |
| `approved` | Test changes a person accepted. They do not turn a `disproven` claim into a `proven` one |
| `asked` | Optional: the words the task started from. **Not written by default**: prompts can hold secrets and receipts are made to be shared. `tna` does not currently write it |

**id.** SHA-256 (hex) of the receipt without `id`, serialised as canonical JSON: object keys sorted, no whitespace, strings and numbers as `JSON.stringify` writes them, UTF-8.

**What it proves.** The id shows that a receipt was not edited after the fact, by accident or in part. It is **not a signature**: anyone can write a receipt with a matching id, so it does not prove who ran anything. What proves a claim is running the check again on the same tree.

**Using it.**

- `tna receipt` shows the latest one. `--json` prints the file, `--md` a short block for a pull request.
- `tna receipt verify [id|file]` checks the id, the chain of `prev`, and whether the tree is the one you have now. Exit 0: intact and covering. 1: not. 2: unreadable.
- `--rerun` restores the tree in a temporary directory, with the ignored files of your checkout, runs the check again and lists claims that differ. Commands written in a receipt from elsewhere are not executed; the commands found in the tree are.

Receipts live in `$(git rev-parse --git-path tna)/receipts/` and are never committed. The same directory keeps the git objects of checked trees so they can be re-run; delete it to reclaim the space.

## Approving a test change

`tna check --ok "<why>"` records the listed findings in `.tna/approved.jsonl`, one line each: `{v, id, finding, kind, path, by, at, why}`. `finding` is a hash of the path, the kind and the text before and after, so it stops applying when the assertion changes again. `tna check --trust '<glob>:value'` writes a rule to `.tna/policy.json`: later changes there that only swap an expected value are not asked about again. Skipped tests, deleted tests, removed assertions and failing tests can never be trusted. Approved and trusted changes are always still listed.

A line counts only if it is already in the base commit (locally: a commit the default branch also has), or was made on this machine with these commands. They need a terminal on both input and output and ask `y/N`; nothing bypasses that. **This guards against an agent approving itself in passing. It does not stop a program that runs as the same user and sets out to forge it.**

In CI, approvals added by the pull request itself are listed and the check still fails: a reviewer has to read them and merge knowingly. To accept them instead, put `"ci": "accept-approvals"` in `.tna/policy.json` on the **base** branch.
