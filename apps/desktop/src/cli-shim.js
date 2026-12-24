/** 把应用自带的 tna 命令放进 ~/.local/bin，终端里也能用，不必另装 Node。 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { t } from "./i18n.js";

const OURS = "# installed by the TNA desktop app";
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

export function installCli({ home, execPath, cli, path = process.env.PATH ?? "" }) {
	const dir = join(home, ".local/bin");
	const file = join(dir, "tna");
	// 人自己用 npm 装的不动它
	if (existsSync(file) && !readFileSync(file, "utf8").includes(OURS)) throw new Error(t("{0} 已经存在，而且不是这个应用装的", file));
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, `#!/bin/sh\n${OURS}\nELECTRON_RUN_AS_NODE=1 exec ${quote(execPath)} --disable-warning=ExperimentalWarning ${quote(cli)} "$@"\n`);
	chmodSync(file, 0o755);
	return { file, dir, onPath: path.split(delimiter).includes(dir) };
}
