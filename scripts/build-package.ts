/**
 * 生成可发布的 npm 包：`node scripts/build-package.ts [输出目录，缺省 dist]`。
 * Node 不给 node_modules 里的 .ts 去类型，所以要编译成 .js；目录结构不变，相对路径照旧成立。
 * 只带 TNA 服务端与本机 agent 执行端，运行时依赖只有 yaml 和 ws；网关执行端要用完整仓库或镜像。
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const out = resolve(process.argv[2] ?? join(root, "dist"));
if (out === root || root.startsWith(`${out}/`)) throw new Error("输出目录不能包含仓库本身");

rmSync(out, { recursive: true, force: true });
execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.build.json"), "--outDir", out], { stdio: "inherit" });
for (const path of ["web/tna", "relay", "config/policy.yaml", "config/tna.example.yaml", "docs/tna/README.md", "docs/tna/http-api.md", "docs/tna/apps.md", "docs/tna/relay.md", "README.md", "README.zh-CN.md", "CHANGELOG.md", "LICENSE"]) {
	mkdirSync(dirname(join(out, path)), { recursive: true });
	cpSync(join(root, path), join(out, path), { recursive: true, filter: (from) => !from.endsWith(".d.ts") && !/node_modules|\.wrangler/.test(from) });
}
chmodSync(join(out, "src/tna/cli.js"), 0o755);

const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const { name, version, type, description, keywords, license, homepage, repository, bugs, engines, bin } = source;
writeFileSync(join(out, "package.json"), `${JSON.stringify({
	name, version, description, keywords, license, homepage, repository, bugs, type, engines,
	bin: Object.fromEntries(Object.entries(bin as Record<string, string>).map(([k, v]) => [k, v.replace(/\.ts$/, ".js")])),
	dependencies: { ws: source.dependencies.ws, yaml: source.dependencies.yaml },
	publishConfig: { access: "public", provenance: true },
}, null, 2)}\n`);
console.log(`${name}@${version} → ${out}`);
