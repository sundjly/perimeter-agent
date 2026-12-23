/** 把 TNA 服务端编译好放进 build/server，连同它的两个依赖：应用装好就能用，不要求人先装 Node。 */
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dirname, "..");
const root = resolve(here, "../..");
const out = join(here, "build/server");
execFileSync(process.execPath, [join(root, "scripts/build-package.ts"), out], { cwd: root, stdio: "inherit" });
for (const name of ["yaml", "ws"]) cpSync(join(root, "node_modules", name), join(out, "node_modules", name), { recursive: true });
// 应用的版本就是服务端的版本，只在根目录的 package.json 里改一处
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const file = join(here, "package.json");
const pkg = readFileSync(file, "utf8");
if (JSON.parse(pkg).version !== version) writeFileSync(file, pkg.replace(/"version": "[^"]*"/, `"version": "${version}"`));
