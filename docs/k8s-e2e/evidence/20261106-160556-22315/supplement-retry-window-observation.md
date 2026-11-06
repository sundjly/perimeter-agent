# 补充证据：clone 快照窗口重试的实例回收窗口实测（W13-r2 过程发现，非本 run 产物）

- 来源：同日另一轮 `up && test`（run `20261106-145807-32633`，transcript 未归档；本文件为该轮输出的**摘录转录**，非原始文件）。
- 该轮 phase2（网关 Pod 删重建后同会话恢复）撞上 gitproxy registry 快照 maxStale 窗口，暴露重试机制的真实行为；修复（重试间隔 4s→45s）后由本 run（`20261106-151546-15827`）与紧邻一轮验证，均 attempt 1 即成功（无自然重试样本，如实标注）。

## 该轮实录（摘录）

```
attempt 1: clone 失败且 gitproxy 审计新增快照过期 deny（0→1）→ 按固定类别重试
attempt 2: 非 clone 类失败（exit 1）→ 不重试，立即失败（证据：.../driver-phase2-attempt2.json）
FAIL: 会话恢复失败（如实记录，见 .../driver-phase2-attempt*.json）
```

- attempt 1 的 driver json：`clone 会话启动失败：repo-clone init 非零退出 —— （init 状态/日志不可得）`（Pod 已被 fail-closed 清理，init 状态不可得属预期）。
- attempt 2（旧实现仅隔 4s）：driver json 只有 `超时未完成`（snapshots=1、无 error 事件）；**网关审计中 attempt 2 期间没有任何新 `session.start`** —— attach 到的是尚未回收的「启动失败」旧会话实例（僵尸快照），不会触发重建。

## 回收后实证（同集群、同会话 id，数分钟后重新 attach）

```
ok: True snapshots: 1 historyFound: True
```
网关审计随后追加完整重建链：`session.start` → `repo.clone`（`clone 完成（repo-clone init，Pod Ready=init exit 0）`，W13-r2 的 cloneVerified 已验证结论语义）→ `session.start（会话就绪）`。

## 结论与处置

- 快照窗口重试不是「立刻重跑就成功」：失败会话实例的回收是分钟级窗口，窗口内的同 id attach 不触发重建。
- 脚本重试间隔 4s → 45s（`run_driver`）；runbook 口径同步更新（等实例回收后再重试，同 id attach 可恢复；仍失败则新建会话）。
