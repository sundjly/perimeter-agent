/**
 * 全套测试跑一遍要十几秒的仓库，一分钟里试不了几处。先只跑相关的那几个测试文件：抓到了就是抓到了，没抓到再跑全套。
 * 猜出来的命令不作数，要先验过：在没动过的代码上通过、而且真的快，才用它。猜错了只是慢，结论不会变。
 */
const RUNNER = /(?:^|\s|\/)(jest|vitest|mocha|ava|pytest|rspec|phpunit)(?=\s|$)/;
/** 只认单独一条命令；拼起来的不去猜 */
const COMPOUND = /[;&|<>`$()\n]/;
/** 值写在后面一个词里的 node 旗标 */
const TAKES_VALUE = /^(-r|--(require|import|loader|experimental-loader|conditions))$/;
const quote = (path: string): string => (/^[\w./@+-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

/** 按各家的命名习惯，一个源码文件的测试可能在哪 */
export function siblings(path: string): string[] {
	const m = /^(.*\/)?([^/]+?)(\.[a-z]+)$/i.exec(path);
	if (!m) return [];
	const [, dir = "", name = "", ext = ""] = m;
	if (ext === ".py") return [`${dir}test_${name}.py`, `tests/test_${name}.py`, `test/test_${name}.py`, `${dir}tests/test_${name}.py`];
	if (ext === ".rb") return [`${dir.replace(/^(lib|app)\//, "spec/")}${name}_spec.rb`];
	const inner = dir.replace(/^(src|lib)\//, "");
	const homes = new Set([dir, `${dir}__tests__/`, "test/", "tests/", `test/${inner}`, `tests/${inner}`]);
	return [...homes].flatMap((home) => [`${home}${name}.test${ext}`, `${home}${name}.spec${ext}`]);
}

/**
 * 把一条测试命令收窄到这几个文件；看不懂就返回 undefined。
 * read 读仓库里的文件（package.json 里的脚本才说得清 npm test 到底跑什么）。
 */
export async function narrow(command: string, tests: string[], sources: string[], read: (path: string) => Promise<string | null | undefined>): Promise<string | undefined> {
	const [, sub = "", bare = ""] = /^(?:cd '([^']+)' && )?([\s\S]*)$/.exec(command)!;
	const inside = (path: string) => (sub === "" ? path : path.startsWith(`${sub}/`) ? path.slice(sub.length + 1) : undefined);
	const local = (paths: string[]) => paths.map(inside).filter((p): p is string => p !== undefined);
	const wrap = (text: string) => (sub === "" ? text : `cd '${sub}' && ${text}`);
	const at = (path: string) => (sub === "" ? path : `${sub}/${path}`);

	let line = bare.trim();
	let viaScript: string | undefined;
	const script = /^(npm|pnpm|yarn|bun)(?:\s+run)?\s+(test[\w:-]*)$/.exec(line) ?? /^(npm)\s+(t)$/.exec(line);
	if (script) {
		try {
			const { scripts } = JSON.parse(await read(at("package.json")) ?? "") as { scripts?: Record<string, unknown> };
			viaScript = line;
			line = String(scripts?.[script[2] === "t" ? "test" : script[2]!] ?? "").trim();
		} catch {
			return undefined;
		}
	}
	if (!line || COMPOUND.test(line)) return undefined;

	if (/^go test\b/.test(line)) {
		const dirs = [...new Set(local([...tests, ...sources]).filter((p) => p.endsWith(".go")).map((p) => `./${p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""}`))];
		return dirs.length && /\s\.\/\.\.\.(\s|$)/.test(line) ? wrap(line.replace(/\s\.\/\.\.\.(?=\s|$)/, () => ` ${dirs.map(quote).join(" ")}`)) : undefined;
	}
	const files = new Set(local(tests));
	for (const path of local(sources).flatMap(siblings).slice(0, 60)) if (!files.has(path) && typeof await read(at(path)) === "string") files.add(path);
	if (files.size === 0) return undefined;
	const list = [...files].map(quote).join(" ");
	if (/^node\s/.test(line) && /\s--test(\s|$)/.test(line)) {
		// 原来的文件与通配换成这几个，旗标连同它的值都留着
		const flags = line.split(/\s+/).slice(1).filter((w, i, all) => w.startsWith("-") || TAKES_VALUE.test(all[i - 1] ?? ""));
		return wrap(`node ${flags.join(" ")} ${list}`);
	}
	if (!RUNNER.test(line)) return undefined;
	return wrap(viaScript === undefined ? `${line} ${list}` : `${viaScript}${/^(yarn|bun)\b/.test(viaScript) ? "" : " --"} ${list}`);
}
