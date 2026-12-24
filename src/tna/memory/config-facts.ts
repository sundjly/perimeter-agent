/** 从 lint、测试、构建配置里提出能用一句话说清的约定。只认固定几种文件，解析不了就跳过 */
import type { Chunk } from "./importer.ts";

type Json = Record<string, unknown>;

/** 去掉注释与尾逗号；字符串里的 // 不动 */
function jsonc(text: string): Json | undefined {
	const bare = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s: string | undefined) => s ?? "").replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, s: string | undefined) => s ?? "");
	try {
		const v = JSON.parse(bare) as unknown;
		return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Json : undefined;
	} catch {
		return undefined;
	}
}
const child = (o: Json | undefined, key: string): Json | undefined => {
	const v = o && Object.hasOwn(o, key) ? o[key] : undefined;
	return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Json : undefined;
};
const word = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : undefined);

const SCRIPTS: Record<string, string> = {
	test: "运行测试", "test:unit": "运行单元测试", "test:e2e": "运行端到端测试", lint: "检查代码规范", typecheck: "检查类型", "type-check": "检查类型", check: "运行检查", build: "构建", format: "格式化代码", dev: "启动开发环境",
};

function packageFacts(text: string, dir: string): Chunk[] {
	const pkg = jsonc(text);
	const scripts = child(pkg, "scripts");
	const runner = /^(pnpm|yarn|bun)@/.exec(word(pkg?.packageManager) ?? "")?.[1] ?? "npm";
	const at = dir ? `在 ${dir} 目录` : "";
	const out: Chunk[] = [];
	for (const [name, what] of Object.entries(SCRIPTS)) {
		const command = word(scripts && Object.hasOwn(scripts, name) ? scripts[name] : undefined);
		if (!command || /no test specified/.test(command)) continue;
		const run = name === "test" && runner !== "bun" ? `${runner} test` : `${runner} run ${name}`;
		out.push({ key: `scripts.${name}`, content: `${at}${what}用 \`${run}\``, quote: `"${name}": "${command}"` });
	}
	const manager = word(pkg?.packageManager);
	if (manager) out.push({ key: "packageManager", content: `${at}包管理器是 ${manager}，不要换用别的`, quote: `"packageManager": "${manager}"` });
	const engines = child(pkg, "engines");
	const node = word(engines?.node);
	if (node) out.push({ key: "engines.node", content: `${at}要求 Node.js 版本 ${node}`, quote: `"node": "${node}"` });
	if (pkg?.type === "module") out.push({ key: "type", content: `${at || "这个仓库"}用 ES 模块（import/export），不写 require`, quote: "\"type\": \"module\"" });
	return out;
}

const TS_FLAGS: Record<string, string> = {
	strict: "TypeScript 开启 strict，新代码要通过严格类型检查",
	noUncheckedIndexedAccess: "TypeScript 开启 noUncheckedIndexedAccess，下标访问要处理 undefined",
	exactOptionalPropertyTypes: "TypeScript 开启 exactOptionalPropertyTypes，可选属性不能显式赋 undefined",
	erasableSyntaxOnly: "TypeScript 只许可擦除语法，不能用 enum、namespace、参数属性",
	noImplicitReturns: "TypeScript 开启 noImplicitReturns，每条分支都要有返回值",
	verbatimModuleSyntax: "TypeScript 开启 verbatimModuleSyntax，只作类型用的导入要写 import type",
};

function tsconfigFacts(text: string): Chunk[] {
	const options = child(jsonc(text), "compilerOptions");
	return Object.entries(TS_FLAGS).filter(([flag]) => options?.[flag] === true).map(([flag, content]) => ({ key: flag, content, quote: `"${flag}": true` }));
}

/** 缩进这一类最常见的格式约定；ini、yaml、json 三种写法都只按「键 值」找 */
function indentFact(tabs: boolean | undefined, size: string | undefined, quote: string): Chunk[] {
	if (tabs) return [{ key: "indent", content: "代码用制表符缩进", quote }];
	return size ? [{ key: "indent", content: `代码用 ${size} 个空格缩进`, quote }] : [];
}

function editorconfigFacts(text: string): Chunk[] {
	const all = /\[\*\]([^[]*)/.exec(text)?.[1] ?? "";
	const value = (k: string): string | undefined => new RegExp(`^\\s*${k}\\s*=\\s*(\\S+)`, "im").exec(all)?.[1]?.toLowerCase();
	const out = indentFact(value("indent_style") === "tab", value("indent_style") === "space" ? value("indent_size") : undefined, all.trim().slice(0, 300));
	if (value("end_of_line") === "lf") out.push({ key: "eol", content: "换行统一用 LF", quote: "end_of_line = lf" });
	return out;
}

function prettierFacts(text: string): Chunk[] {
	const value = (k: string): string | undefined => new RegExp(`["']?${k}["']?\\s*:\\s*["']?([\\w.]+)`).exec(text)?.[1];
	const quote = text.trim().slice(0, 300);
	const out: Chunk[] = [{ key: "tool", content: "代码格式由 Prettier 统一，提交前先格式化", quote }, ...indentFact(value("useTabs") === "true", value("tabWidth"), quote)];
	if (value("singleQuote") === "true") out.push({ key: "quotes", content: "字符串用单引号", quote });
	if (value("semi") === "false") out.push({ key: "semi", content: "语句末尾不写分号", quote });
	const width = value("printWidth");
	if (width) out.push({ key: "width", content: `每行不超过 ${width} 个字符`, quote });
	return out;
}

const firstLines = (text: string): string => text.trim().split("\n").slice(0, 5).join("\n").slice(0, 300);

function pyprojectFacts(text: string): Chunk[] {
	const out: Chunk[] = [];
	const python = /^requires-python\s*=\s*["']([^"']+)/m.exec(text);
	if (python) out.push({ key: "python", content: `要求 Python 版本 ${python[1]}`, quote: python[0] });
	const width = /^line-length\s*=\s*(\d+)/m.exec(text);
	if (width) out.push({ key: "width", content: `Python 每行不超过 ${width[1]} 个字符`, quote: width[0] });
	for (const [name, content] of [["ruff", "Python 代码规范用 Ruff 检查"], ["black", "Python 代码格式由 Black 统一"], ["mypy", "Python 类型用 mypy 检查"], ["pytest", "Python 测试用 pytest"]] as const) {
		const section = new RegExp(`^\\[tool\\.${name}[^\\]]*\\]`, "m").exec(text);
		if (section) out.push({ key: name, content, quote: section[0] });
	}
	return out;
}

/** 不是已知配置文件时返回 undefined，由调用方按文档处理 */
export function configFacts(path: string, text: string): Chunk[] | undefined {
	const slash = path.lastIndexOf("/");
	const name = path.slice(slash + 1);
	const dir = slash < 0 ? "" : path.slice(0, slash);
	if (name === "package.json") return packageFacts(text, dir);
	if (name === "tsconfig.json") return tsconfigFacts(text);
	if (name === ".editorconfig") return editorconfigFacts(text);
	if (/^\.prettierrc/.test(name)) return prettierFacts(text);
	if (name === "pyproject.toml") return pyprojectFacts(text);
	if (name === "ruff.toml") return pyprojectFacts(`[tool.ruff]\n${text}`);
	if (/^(\.eslintrc|eslint\.config\.)/.test(name)) return [{ key: "tool", content: `代码规范用 ESLint 检查，规则写在 ${path}`, quote: firstLines(text) }];
	if (/^biome\.jsonc?$/.test(name)) return [{ key: "tool", content: `代码规范与格式用 Biome 检查，规则写在 ${path}`, quote: firstLines(text) }];
	const runner = /^(vitest|jest)\.config\./.exec(name)?.[1];
	if (runner) return [{ key: "tool", content: `测试用 ${runner === "jest" ? "Jest" : "Vitest"}，配置在 ${path}`, quote: firstLines(text) }];
	if (/^\.golangci\.ya?ml$/.test(name)) return [{ key: "tool", content: `Go 代码规范用 golangci-lint 检查，规则写在 ${path}`, quote: firstLines(text) }];
	if (name === "go.mod") {
		const go = /^go\s+(\S+)/m.exec(text);
		return go ? [{ key: "go", content: `Go 版本是 ${go[1]}`, quote: go[0] }] : [];
	}
	if (name === "Makefile") {
		return [...text.matchAll(/^(test|lint|build|fmt|format|check)\s*:(?!=)[^\n]*/gm)].map((m) => ({ key: `target.${m[1]}`, content: `可以用 \`make ${m[1]}\`（${dir ? `在 ${dir} 目录` : "仓库根目录"}）`, quote: m[0] }));
	}
	return undefined;
}
