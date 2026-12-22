import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseDiff } from "../src/tna/review/diff.ts";

const head = (p: string) => `diff --git a/${p} b/${p}\nindex 1111111..2222222 100644\n--- a/${p}\n+++ b/${p}\n`;

test("解析真实 git 产出：增删改、重命名、二进制、权限、特殊路径", () => {
	const dir = mkdtempSync(join(tmpdir(), "tna-diff-"));
	try {
		const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
		git("init", "-q");
		writeFileSync(join(dir, "mod.txt"), "a\n--- a/x\n+++ b/x\nz\n");
		writeFileSync(join(dir, "gone.txt"), "bye\n");
		writeFileSync(join(dir, "old name.txt"), "keep\nkeep2\nkeep3\n");
		writeFileSync(join(dir, "mode.sh"), "echo\n");
		git("add", "-A");
		git("commit", "-qm", "one");
		writeFileSync(join(dir, "mod.txt"), "a\n-- a/x\n++ b/x\nz");
		unlinkSync(join(dir, "gone.txt"));
		renameSync(join(dir, "old name.txt"), join(dir, "新 名.txt"));
		writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 1, 2, 0]));
		writeFileSync(join(dir, "empty"), "");
		writeFileSync(join(dir, "with space.txt"), "x\n");
		writeFileSync(join(dir, 'q"uote\t.txt'), "x\n");
		git("add", "-A");
		git("update-index", "--chmod=+x", "mode.sh");
		for (const extra of [[], ["--binary"]]) {
			const files = parseDiff(git("diff", "--cached", "-M", ...extra));
			const by = new Map(files.map((f) => [f.newPath ?? f.oldPath, f]));
			assert.equal(by.get("gone.txt")?.status, "deleted");
			assert.equal(by.get("新 名.txt")?.status, "renamed");
			assert.equal(by.get("新 名.txt")?.oldPath, "old name.txt");
			assert.equal(by.get("新 名.txt")?.hunks.length, 0);
			assert.equal(by.get("bin.dat")?.binary, true);
			assert.equal(by.get("empty")?.status, "added");
			assert.equal(by.get("with space.txt")?.status, "added");
			assert.equal(by.get('q"uote\t.txt')?.status, "added");
			assert.equal(by.get("mode.sh")?.modeChanged, true);
			const mod = by.get("mod.txt")!;
			assert.equal(mod.noNewlineAtEnd, true);
			assert.deepEqual(mod.hunks[0]!.lines.filter((l) => l.kind === "add").map((l) => [l.text, l.newLine]), [["-- a/x", 2], ["++ b/x", 3], ["z", 4]]);
			assert.equal(files.length, 8);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("hunk 内形如文件头的行按行数消费，不会被当成新文件", () => {
	const files = parseDiff(`${head("a.txt")}@@ -1,2 +1,2 @@\n--- a/evil\n-diff --git a/q b/q\n+++ b/evil\n+@@ -1 +1 @@\n`);
	assert.equal(files.length, 1);
	assert.equal(files[0]!.hunks[0]!.lines.length, 4);
});

test("畸形输入一律抛错", () => {
	const bad = [
		"hello",
		"--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
		"diff --git a/x b/x\nnonsense\n",
		`${head("x")}`,
		`${head("x")}@@ -1,3 +1,3 @@\n a\n`,
		`${head("x")}@@ -1 +1 @@\n-a\n+b\n+c\n`,
		`${head("x")}@@ bad @@\n`,
		`${head("x")}@@ -1 +1 @@\n*a\n`,
		"diff --git a/x b/x\n--- a/x\n@@ -1 +1 @@\n-a\n+b\n",
		"diff --git a/x b/x\nrename from x\n",
		'diff --git "a/x b/x\n',
		"diff --git a/../etc b/../etc\nnew file mode 100644\n",
		"diff --git a/x b/x\nindex 1..2 100644\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-a\n+b\n",
		"diff --cc x\n",
	];
	for (const text of bad) assert.throws(() => parseDiff(text), /diff 格式错误/, JSON.stringify(text));
	assert.deepEqual(parseDiff(""), []);
});

test("模糊测试：随机破坏的输入要么解析成功要么抛错，不会卡死", () => {
	let seed = 7;
	const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
	const atoms = ["diff --git ", "a/x", " b/x", "\n", "--- ", "+++ ", "@@ -1,2 +1,3 @@", "@@ -0,0 +999999999 @@", "+", "-", " ", "\\", '"', "\\303", "rename from ", "Binary files a differ", "/dev/null", "GIT binary patch", "new file mode 100644"];
	const valid = `${head("x")}@@ -1,2 +1,2 @@\n ctx\n-a\n+b\n`;
	const started = Date.now();
	let threw = 0;
	for (let i = 0; i < 4000; i++) {
		let s = i % 2 ? valid : "";
		for (let k = rnd(12); k >= 0; k--) {
			const at = rnd(s.length + 1);
			s = s.slice(0, at) + atoms[rnd(atoms.length)] + s.slice(at + rnd(4));
		}
		try {
			assert.ok(Array.isArray(parseDiff(s)));
		} catch (err) {
			assert.match((err as Error).message, /diff 格式错误/);
			threw++;
		}
	}
	assert.ok(threw > 1000);
	assert.ok(Date.now() - started < 10_000);
});
