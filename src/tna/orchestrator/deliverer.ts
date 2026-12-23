/**
 * 验收后的交付：把审过的工作区内容作为起点之上的单个提交推到 `tna/<任务>`。
 * 接力的子任务，提交接在前一个子任务已交付的提交后面。只推这一个分支、从不 --force、从不合并。提交 id 由内容与传入时间唯一决定，
 * 所以重试不会产生第二个提交，对账只需比较远端指向。
 */
import { hashOf, TnaError } from "../db.ts";
import type { WorkspaceGit } from "./workspace-git.ts";
import type { Deliverer, DeliverInput, EffectIo, ReconcileResult } from "./ports.ts";

export const deliveryBranch = (taskId: string): string => `refs/heads/tna/${taskId}`;

export class GitBranchDeliverer implements Deliverer {
	#git: WorkspaceGit;

	constructor(git: WorkspaceGit) {
		this.#git = git;
	}

	/** 交给副作用账本用：ledger.perform(ctx, taskId, intent, deliverer.io(input)) */
	io(input: DeliverInput): EffectIo {
		return { execute: () => this.deliver(input), reconcile: () => this.reconcile(input) };
	}

	#check(input: DeliverInput): string {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.taskId)) throw new TnaError("invalid_input", "任务 id 不能用作分支名");
		if (!input.message.trim() || input.message.includes("\0") || !Number.isSafeInteger(input.date) || input.date < 0) {
			throw new TnaError("invalid_input", "提交说明或时间无效");
		}
		const session = this.#git.session(input.sessionRef);
		if (session.tenantId !== input.tenantId || session.taskId !== input.taskId || session.repo !== input.repo) {
			throw new TnaError("forbidden", "工作区与交付任务不符");
		}
		// 起点里有前一个子任务的改动：它没交付就推，等于替它把没点头的东西推出去
		if (session.stack !== undefined && input.onto === undefined) throw new TnaError("conflict", "本任务接着前一个子任务的成果做，要等它先交付");
		return deliveryBranch(input.taskId);
	}

	#key(input: DeliverInput): string {
		const { tenantId, taskId, repo, sessionRef, message, date, expectedTree, onto } = input;
		return hashOf({ tenantId, taskId, repo, sessionRef, message, date, expectedTree, ...(onto ? { onto } : {}) });
	}

	async deliver(input: DeliverInput): Promise<string> {
		const branch = this.#check(input);
		return this.#git.withSnapshot(input.sessionRef, async (snapshot) => {
			if (input.expectedTree !== undefined && snapshot.diff.tree !== input.expectedTree) {
				throw new TnaError("conflict", "工作区内容在审阅之后发生了变化，拒绝交付");
			}
			const commit = await snapshot.commit(input.message, input.date, input.onto);
			this.#git.saveDelivery(input.taskId, { key: this.#key(input), commit });
			const before = await this.#git.remoteHead(input.sessionRef, branch);
			if (before === commit) return commit;
			// 别人已经把同样的内容推上去了：就是交付到了
			if (before !== undefined && await snapshot.remoteTree(branch) === snapshot.diff.tree) return before;
			try {
				await snapshot.push(commit, branch);
			} catch (err) {
				const now = await this.#git.remoteHead(input.sessionRef, branch);
				if (now !== undefined && now !== commit) throw new TnaError("conflict", "推送被拒绝：远端分支已有别的内容");
				throw err;
			}
			if (await this.#git.remoteHead(input.sessionRef, branch) !== commit) throw new TnaError("unavailable", "推送后远端分支不是预期提交");
			return commit;
		});
	}

	async reconcile(input: DeliverInput): Promise<ReconcileResult> {
		const branch = this.#check(input);
		try {
			const head = await this.#git.remoteHead(input.sessionRef, branch);
			if (head === undefined) return { happened: false };
			const saved = this.#git.delivery(input.taskId);
			const known = saved?.key === this.#key(input) ? saved.commit : undefined;
			if (head === known) return { happened: true, result: head };
			return await this.#git.withSnapshot(input.sessionRef, async (snapshot): Promise<ReconcileResult> => {
				const same = head === (known ?? await snapshot.commit(input.message, input.date, input.onto))
					|| (input.expectedTree !== undefined && await snapshot.remoteTree(branch) === input.expectedTree);
				// 分支上是别的内容：说不清是谁推的，交给人
				return same ? { happened: true, result: head } : { happened: "unknown" };
			});
		} catch {
			return { happened: "unknown" };
		}
	}
}
