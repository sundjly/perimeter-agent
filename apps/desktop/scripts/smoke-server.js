/** Windows 冒烟用的第二台服务器：不跑任务，只让桌面应用有处可连。用法：node smoke-server.js <端口> <目录>；配对码写进 <目录>/pairing.json */
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [port, dir] = process.argv.slice(2);
const server = join(import.meta.dirname, "../build/server/src/tna");
const load = (file) => import(new URL(`file:///${join(server, file).replaceAll("\\", "/").replace(/^\/+/, "")}`));
const home = join(dir, "other");
mkdirSync(home, { recursive: true });
process.env.TNA_HOME = home;
const { createConfig, localActor, localToken, openHome, TOKEN_ENV } = await load("cli/home.js");
const { loadServerConfig } = await load("server-config.js");
const { startTna } = await load("main.js");
const opened = openHome();
const source = join(dir, "shop");
execFileSync("git", ["-C", source, "rev-parse", "HEAD"]);
createConfig(opened, [{ id: "claude", name: "Claude Code", kind: "claude", command: "claude", args: [] }], { source, name: "shop", checks: [] }, Number(port));
const token = localToken(opened);
const runtime = await startTna(loadServerConfig(opened.config, { ...process.env, [TOKEN_ENV]: token }), () => {});
const post = async (path, body) => {
	const res = await fetch(`${runtime.url}/api/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "x-actor": encodeURIComponent(localActor()), "content-type": "application/json" }, body: JSON.stringify(body) });
	if (!res.ok) throw new Error(`${path} → ${res.status} ${await res.text()}`);
	return res.json();
};
const { createRelay } = await load("relay/server.js");
const relay = createRelay({ webRoot: join(server, "../../relay/public") });
await new Promise((done) => relay.listen(0, "127.0.0.1", done));
await post("/remote/relay", { url: `http://127.0.0.1:${relay.address().port}` });
await post("/remote", { mode: "relay" });
// 写完再改名：等着它的一方不会读到半个文件
writeFileSync(join(dir, "pairing.tmp"), JSON.stringify(await post("/devices/pairings", {})));
renameSync(join(dir, "pairing.tmp"), join(dir, "pairing.json"));
console.log(`第二台：${runtime.url}`);
