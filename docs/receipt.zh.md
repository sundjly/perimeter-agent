# TNA 收据，格式 v1

[English](receipt.md)

一张收据记下对一次改动的一次检查：查的到底是哪一份内容，这次运行说明了什么。它是一个 JSON 文件，不绑定任何工具。`tna check` 每给出一次结果就写一张。

```json
{
  "format": "tna-receipt", "v": 1,
  "id": "<sha256，64 位十六进制>",
  "prev": "<这份检出里上一张收据的编号，或 null>",
  "at": "2026-01-02T03:04:05.000Z",
  "tool": { "name": "tna", "version": "1.0.0" },
  "subject": { "base": "<提交号>", "tree": "<git 树对象号>" },
  "claims": [
    { "what": "tests pass", "command": "npm test", "result": "proven" },
    { "what": "no test was skipped, deleted or loosened", "result": "disproven", "at": [{ "file": "test/a.test.js", "line": 3 }] }
  ],
  "approved": [{ "finding": "<sha256>", "by": "名字", "at": "<时间>", "why": "理由" }],
  "verdict": "ok | unwatched | bent | not_run"
}
```

| 字段 | 含义 |
|---|---|
| `subject.tree` | 查的那一份内容的 git 树：已提交、未提交和未跟踪的文件。被忽略的文件（装好的依赖）和子模块里没提交的改动不在其中 |
| `subject.base` | 拿来对比的提交 |
| `claims[].result` | `proven`（已证明）、`disproven`（不成立）、`unproven`（没证明）。没跑过的东西永远不写 `proven`。开跑时文件又变了的，靠运行得出的结论一律 `unproven` |
| `claims[].command` | 一行一条命令，各自单独运行 |
| `approved` | 人认下的测试改动。认可不会把 `disproven` 变成 `proven` |
| `asked` | 可选：任务最初的原话。**默认不写**：原话里可能有密钥，而收据是拿来给别人看的。`tna` 目前不写它 |

`claims[].what` 是固定的英文短句，方便不同工具对照。

**id。** 去掉 `id` 后的整张收据按规范化 JSON 序列化，再取 SHA-256（十六进制）：对象的键排序、没有空白、字符串和数字按 `JSON.stringify` 的写法、UTF-8。

**它能证明什么。** 编号能看出收据事后有没有被改过（不小心改的，或只改了一部分）。它**不是签名**：任何人都能写一张编号对得上的收据，所以它证明不了是谁跑的。能证明结论的，是在同一棵树上再查一遍。

**怎么用。**

- `tna receipt` 看最近一张。`--json` 原样输出，`--md` 给一小块可以贴进 PR 的文字。
- `tna receipt verify [编号|文件]` 核对编号、`prev` 链，以及那棵树是不是你现在的内容。退出码 0：没改过且覆盖；1：不是；2：读不了。
- `--rerun` 在临时目录里还原那棵树，带上你这份检出里被忽略的文件，再查一遍，列出不一致的结论。别处来的收据里写的命令不会执行，只执行从那棵树里认出的命令。

收据放在 `$(git rev-parse --git-path tna)/receipts/`，从不提交。同一个目录里还存着查过的树的 git 对象，供重跑用；删掉即可回收空间。

## 认下一处测试改动

`tna check --ok "<为什么>"` 把列出的几处记进 `.tna/approved.jsonl`，一处一行：`{v, id, finding, kind, path, by, at, why}`。`finding` 是路径、种类和改动前后文字的哈希，那条断言再改就不再适用。`tna check --trust '<路径模式>:value'` 往 `.tna/policy.json` 写一条规则：以后那里只换了期望值的改动不再问。跳过的测试、删掉的测试、删掉的断言和通不过的测试永远不能定规则。认过的和按规则放行的，始终照样列出来。

一行算数，要么起点提交里就有（本机上：默认分支也有的提交），要么是在这台电脑上用上面的命令做的。这些命令要求输入和输出都是终端并询问 `y/N`，没有任何办法跳过。**它挡的是 agent 顺手给自己放行，挡不住以同一个用户身份运行、存心伪造的程序。**

在 CI 里，PR 自己带来的认可会列出来，但检查照样不过：要由审阅人看过之后自己决定合并。想让它们算数，在**起点分支**的 `.tna/policy.json` 里写 `"ci": "accept-approvals"`。
