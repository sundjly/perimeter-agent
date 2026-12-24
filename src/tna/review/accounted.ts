/**
 * 引擎说得清「做了什么」的命令：只读、打印、构建、测试、本地版本控制、装依赖。
 * 清单之外的一律算看不出来：任务要让人看一眼，但不因此算不可逆。
 */
import { analyzeCommand, base, headIndex, parseShell, positionals } from "./commands.ts";
import { chdir, type RepoFiles, scriptBody, scriptRef } from "./scripts.ts";

const words = (s: string): Set<string> => new Set(s.split(/\s+/).filter(Boolean));

/** 怎么带参数都只读、只打印，或只动工作区里的文件 */
const PLAIN = words(`ls cat bat head tail less more wc grep egrep fgrep rg ag fd jq sort uniq cut tr comm diff cmp file stat du df tree pwd cd pushd popd
	which whereis type echo printf date sleep seq basename dirname realpath readlink md5sum sha1sum sha256sum shasum base64 xxd od hexdump strings column nl
	env printenv true false : test [ [[ read exit return export unset set local shift wait declare readonly ps top free uname whoami id hostname nproc lsof netstat ss
	ping dig nslookup man help history kill pkill clear tar zip unzip gzip gunzip paste join fold fmt rev tac yes for while if then else elif fi do done case esac } {`);
/** 写文件的：目标在工作区或临时目录里才算说得清 */
const WRITES = words("rm rmdir mkdir touch cp mv ln tee chmod sed install");
/** 构建、检查、测试工具 */
const TOOLS = words(`tsc eslint prettier biome jest vitest mocha ava tap playwright cypress pytest tox nox ruff mypy pyright black flake8 pylint isort autopep8
	rubocop rspec phpunit phpstan golangci-lint gofmt goimports rustfmt rustc shellcheck hadolint yamllint markdownlint stylelint vite webpack rollup esbuild swc
	cmake ctest ninja gcc g++ clang javac ktlint swiftlint swiftformat clang-format clang-tidy vue-tsc svelte-check`);
const SAFE_TARGET = /^(test|tests|t|build|lint|check|checks|typecheck|type-check|tsc|format|fmt|compile|coverage|cov|unit|e2e|dev|start|serve|clean|all|docs)([:_.-](?!.*(prod|deploy|publish|release|ship))[\w:.-]*)?$/i;

/** 子命令说了算的程序：第一个位置参数在表里才算说得清 */
const SUBCOMMANDS: Readonly<Record<string, Set<string>>> = {
	go: words("build test vet fmt mod list env version doc get help work"),
	cargo: words("build test check clippy fmt doc bench tree metadata add remove update fetch clean version search nextest"),
	mvn: words("test compile package verify clean dependency:tree validate install"),
	gradle: words("test build check clean assemble dependencies lint tasks compileJava"),
	dotnet: words("build test restore format list clean --info --version"),
	mix: words("test compile deps.get format credo"),
	swift: words("build test package"),
	flutter: words("test analyze build pub format doctor"),
	dart: words("test analyze format pub"),
	pip: words("install list show freeze check download config"),
	poetry: words("install add update lock show check"),
	uv: words("sync add lock tree venv"),
	pdm: words("install add update lock list sync"),
	rails: words("test routes about stats"),
	openssl: words("rand dgst version x509"),
	gem: words("install list env search info"),
	bundle: words("install check list show update lock outdated"),
	composer: words("install show validate outdated require update dump-autoload test"),
	brew: words("list info search"),
	"apt-get": words("update install"),
	apt: words("update install list show search"),
	helm: words("template lint list status show history search repo version get dependency"),
	terraform: words("plan validate fmt init show output providers version graph"),
	kubectl: words("get describe logs top explain version api-resources api-versions diff cluster-info wait kustomize"),
	docker: words("build ps images logs inspect stats version info compose network history"),
	vercel: words("ls list inspect logs env whoami build dev pull"),
};
const ALIASES: Readonly<Record<string, string>> = { gradlew: "gradle", mvnw: "mvn", pip3: "pip", tofu: "terraform", terragrunt: "terraform", oc: "kubectl", podman: "docker", nerdctl: "docker" };
const GIT = words(`status diff log show add commit checkout switch branch fetch pull merge rebase stash restore reset rev-parse rev-list ls-files ls-tree ls-remote blame grep
	remote init clone tag cherry-pick revert clean worktree describe shortlog reflog mv rm cat-file merge-base apply am format-patch submodule push name-rev symbolic-ref
	for-each-ref show-ref count-objects help version range-diff bisect`);
/** 先取一层壳子，里面的才是要看的命令 */
const RUNNERS: Readonly<Record<string, RegExp>> = { npx: /^/, bunx: /^/, bundle: /^exec$/, poetry: /^run$/, pipenv: /^run$/, uv: /^run$/, pdm: /^run$/, rye: /^run$/ };

/** 钩子不进改动，却会在以后替人跑起来 */
const outside = (path: string): boolean => (/(^|\/)\.git\//.test(path) || /^(\/(?!tmp\/|dev\/null$|dev\/std)|~|\$\{?HOME\b)/.test(path) || /(^|\/)\.\.(\/|$)/.test(path));
/** 看着只读的程序，靠这几个开关替人再跑一条命令 */
const RUNS_MORE = /^--?(exec(-batch)?|pre|to-command|checkpoint-action|(use-)?compress-program|post-renderer)(=|$)/;
const REMOTE_PACKAGE = /^(https?:|git[+:@]|ssh:|github:)/;
/** 语句里调了不认得的函数：读不读得出来要看函数 */
const SQL_CALL = /\b(?!(?:count|max|min|sum|avg|now|version|coalesce|lower|upper|length|round|date|date_trunc|extract|to_char|cast|concat|substr(?:ing)?|json\w*|array_agg|string_agg|in|values|exists|as|and|or|on|where|from|over|pg_[a-z]*size[a-z_]*|current_\w+)\b)[a-z_]\w*\s*\(/i;
const readsOnly = (sql: string): boolean => sql.split(";").every((part) => !part.trim() || (READ_SQL.test(part) && !SQL_CALL.test(part)));
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:|\/|$)/i;
/** 只打印版本、拼接字符串之类的内联代码 */
const PRINT_ONLY = /^(\s*(import\s+(sys|json|math|re|platform)\b|(print|console\.log)\s*\(\s*[\w.\s'"+,[\]-]*\))\s*;?)+\s*$/;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$/i;
const READ_SQL = /^\s*(select|with|explain|show|describe|pragma\s+\w+\s*;?\s*$|\\d|\.tables|\.schema)\b/i;

function inline(args: string[], flags: RegExp): boolean | undefined {
	const at = args.findIndex((a) => flags.test(a));
	return at < 0 ? undefined : PRINT_ONLY.test(args[at + 1] ?? "");
}

function known(name: string, args: string[], depth: number): boolean {
	const prog = ALIASES[name] ?? name;
	const pos = positionals(args);
	const first = pos[0] ?? "";
	if (args.some((x) => RUNS_MORE.test(x)) && prog !== "git" && prog !== "find") return false;
	if (args.some((x) => /^--dry-?run(=(client|server|true))?$/.test(x)) && (SUBCOMMANDS[prog] || /^(git|npm|pnpm|yarn|bun|make|rsync|aws|gh|twine|changeset|semantic-release|goreleaser)$/.test(prog))) return true;
	if (args.length === 1 && /^(--version|-v|-V|--help|-h|version)$/.test(args[0]!)) return true;
	const runner = RUNNERS[prog];
	if (runner) {
		const at = args.findIndex((a) => !a.startsWith("-"));
		if (at >= 0 && runner.test(args[at]!)) {
			const rest = args.slice(/^(npx|bunx)$/.test(prog) ? at : at + 1).filter((a, i) => i > 0 || !a.startsWith("-"));
			return rest.length > 0 && known(base(rest[0]!), rest.slice(1), depth);
		}
	}
	if (prog === "fd" && args.some((a) => /^-[xX]$/.test(a))) return false;
	if (prog === "sed" && args.some((a) => /^\d*,?\d*e(\s|$)/.test(a))) return false;
	if (PLAIN.has(prog) || TOOLS.has(prog)) return true;
	if (WRITES.has(prog)) return !args.some((a) => !a.startsWith("-") && outside(a) && !(prog === "sed" && /^\/.*\/[a-z]*$|^s./.test(a)));
	if (prog === "awk") return !args.some((a) => /system\s*\(|\|\s*"|>\s*"/.test(a));
	if (prog === "find") return !args.some((a) => /^-(delete|exec|execdir|ok)$/.test(a)) || args.some((a, i) => /^-exec/.test(a) && PLAIN.has(base(args[i + 1] ?? "")));
	if (prog === "git") {
		if (args.some((a, i) => args[i - 1] === "-c" && !/^(user|color|commit|init|advice|core\.(autocrlf|quotepath))[.=]?/i.test(a))) return false;
		const at = args.findIndex((a, i) => !a.startsWith("-") && !/^-[cC]$/.test(args[i - 1] ?? ""));
		const sub = args[at] ?? "";
		if (sub === "config") return !args.some((a) => a === "--global" || a === "--system");
		if (args.slice(at + 1).some((a) => /^(-x|--exec)(=|$)/.test(a)) || (sub === "bisect" && args[at + 1] === "run") || (sub === "submodule" && args.includes("foreach"))) return false;
		// 删的是没进 git 的文件，找不回来；-n 只是看看
		if (sub === "clean") return args.slice(at + 1).some((a) => /^-[a-z]*n|^--dry-run$/.test(a)) || !args.slice(at + 1).some((a) => /^-[a-z]*f|^--force$/.test(a));
		return GIT.has(sub);
	}
	if (/^(npm|pnpm|yarn|bun)$/.test(prog)) {
		if (prog === "yarn" && first === "workspaces") return pos[1] === "list" || pos[1] === "info";
		if (/^(init|create)$/.test(first) && pos.length > 1 || pos.some((p) => REMOTE_PACKAGE.test(p))) return false;
		if (/^(install|i|ci|add|remove|uninstall|rm|ls|list|outdated|view|info|audit|why|explain|pack|test|t|link|dedupe|update|up|prune|rebuild|init|create)?$/.test(first)) return !args.includes("-g") && !args.includes("--global");
		if (first === "exec" || first === "dlx") return pos.length > 1 && known(base(pos[1]!), args.slice(args.indexOf(pos[1]!) + 1), depth);
		return SAFE_TARGET.test(first === "run" || first === "run-script" ? pos[1] ?? "" : prog === "npm" ? "\0" : first);
	}
	if (/^(make|just|task|rake)$/.test(prog)) return pos.filter((p) => !p.includes("=")).every((p) => SAFE_TARGET.test(p));
	if (/^python[\d.]*$/.test(prog)) {
		const code = inline(args, /^-c$/);
		if (code !== undefined) return code;
		const m = args.indexOf("-m");
		if (m >= 0) return /^(pytest|unittest|pip|venv|mypy|ruff|black|flake8|isort|pylint|compileall|json\.tool|http\.server|build|coverage|tox|doctest)$/.test(args[m + 1] ?? "");
		if (/(^|\/)manage\.py$/.test(first)) return /^(test|check|makemigrations|showmigrations|runserver|collectstatic)$/.test(pos[1] ?? "");
		return TEST_FILE.test(first);
	}
	if (/^(node|deno|tsx|ts-node)$/.test(prog)) {
		const code = inline(args, /^(-e|-p|--eval|--print)$/);
		if (code !== undefined) return code;
		return args.includes("--test") || args.includes("--check") || first === "test" || TEST_FILE.test(first);
	}
	if (/^(sh|bash|zsh|dash)$/.test(prog)) {
		const at = args.findIndex((a) => /^-[a-z]*c$/.test(a));
		return at >= 0 ? unaccounted(args[at + 1] ?? "", depth + 1).length === 0 : args.includes("-n");
	}
	if (prog === "eval") return unaccounted(args.join(" "), depth + 1).length === 0;
	if (prog === "source" || prog === ".") return /(^|\/)activate$/.test(first);
	if (prog === "curl" || prog === "wget") {
		// 改数据的请求在不可逆清单里；这里只看它往工作区外写了什么
		const at = args.findIndex((a) => /^(-o|-O|--output|--output-document)$/.test(a));
		if (at >= 0 && outside(args[at + 1] ?? "") || args.some((a) => /^(-K|--config)$/.test(a))) return false;
		// 往外部地址带了变量或别的命令的输出：可能是密钥
		return !args.some((a) => /[$`]/.test(a)) || args.every((a) => !/^https?:|^[$`]/i.test(a) || LOCAL_URL.test(a));
	}
	if (/^(psql|mysql|mariadb|sqlite3|clickhouse-client)$/.test(prog)) {
		const sql = prog === "sqlite3" ? pos.slice(1) : args.flatMap((a, i) => (/^(-c|-e|--command|--execute|-q|--query)$/.test(args[i - 1] ?? "") ? [a] : []));
		if (prog === "sqlite3" && /^[\w.-]+\.(db|sqlite3?)$/i.test(first) && /test|fixture|tmp/i.test(first)) return true;
		return sql.length > 0 && sql.every(readsOnly);
	}
	if (prog === "redis-cli") return /^(get|mget|keys|scan|info|ping|ttl|type|exists|llen|hget|hgetall|smembers|zrange|dbsize)$/i.test(pos.find((p) => !/^\d+$/.test(p)) ?? "");
	if (prog === "aws") {
		const verb = pos[1] ?? "";
		return /^(list|describe|get|head)(-|$)/.test(verb) || (first === "s3" && verb === "ls") || (first === "logs" && /^(tail|filter-log-events)$/.test(verb)) || (first === "sts") || first === "configure" && verb === "list";
	}
	if (prog === "gcloud" || prog === "az") return pos.some((p) => /^(list|describe|show|get|get-value|read|tail)$/.test(p)) && !pos.some((p) => /^(create|delete|update|set|deploy|add|remove)/.test(p));
	if (prog === "gh") {
		if (first === "api") return !args.some((a) => /^(-X|--method|-f|-F|--field|--raw-field|--input)/.test(a));
		if (first === "search" || first === "status" || first === "browse") return true;
		return /^(pr|issue|repo|run|workflow|release|gist|label|cache)$/.test(first) && /^(view|list|diff|checks|status|create|comment|checkout|edit|watch|download|clone)$/.test(pos[1] ?? "")
			&& !(/^(release|repo|workflow)$/.test(first) && /^(create|edit)$/.test(pos[1] ?? ""));
	}
	const subs = SUBCOMMANDS[prog];
	if (!subs || pos.some((p) => REMOTE_PACKAGE.test(p))) return false;
	const sub = prog === "docker" || prog === "kubectl" ? pos.find((p) => subs.has(p)) === first ? first : pos.find((p) => subs.has(p)) ?? "" : first;
	if (prog === "docker" && sub === "compose") return /^(up|ps|logs|build|config|down|pull|stop|start|restart|images|top|version)$/.test(pos[1] ?? "") && !args.includes("-v") && !args.includes("--volumes");
	return subs.has(sub) || (prog === "terraform" && first === "state" && /^(list|show)$/.test(pos[1] ?? ""));
}

const shown = (argv: string[]): string => {
	const text = argv.join(" ").replace(/\s+/g, " ");
	return text.length > 100 ? `${text.slice(0, 100)}…` : text;
};

/** 返回这条命令里说不清的每一段 */
export function unaccounted(command: string, depth = 0, files?: RepoFiles, cwd = ""): string[] {
	if (command.length > 64 * 1024 || depth > 4) return [shown([command.slice(0, 120)])];
	const { segments, nested, heredocs } = parseShell(command);
	let dir = cwd;
	const out = nested.flatMap((inner) => unaccounted(inner, depth + 1, files, dir));
	for (const { body, owners } of heredocs) {
		if (owners.some((w) => /^(sh|bash|zsh|dash)$/.test(base(w)))) out.push(...unaccounted(body, depth + 1, files, dir));
	}
	for (const { argv, outs } of segments) {
		const head = headIndex(argv);
		const word = argv[head] ?? "";
		if (/^\w+=/.test(word) && head === argv.length - 1) continue;
		if (base(word) === "cd") dir = chdir(dir, argv[head + 1]);
		// 读到了内容的脚本和目标按内容算；程序代码读到也说不清它做什么
		const ref = argv.length > head ? scriptRef(argv.slice(head), dir) : undefined;
		const found = ref && scriptBody(ref, files);
		const explained = found && ref!.kind !== "code" && !/^#!.*\b(python|node|ruby|perl)/.test(found.body)
			? ref!.kind === "sql" ? readsOnly(found.body.replace(/--.*$/gm, ""))
				: unaccounted(found.body, depth + 1, files, dir).length === 0
			: undefined;
		const fine = explained ?? (known(base(word), argv.slice(head + 1), depth) && !(/^\.{0,2}\//.test(word) && !/(^|\/)(gradlew|mvnw)$|(^|\/)node_modules\/\.bin\//.test(word)));
		if (outs.some(outside) || !fine) out.push(shown(argv));
		if (out.length >= 20) break;
	}
	return out;
}

/** 说得清、但碰的是别处的服务或进程：做两遍可能不一样 */
const ELSEWHERE = words("gh curl wget docker podman nerdctl kubectl oc helm terraform tofu terragrunt aws gcloud az vercel psql mysql mariadb sqlite3 clickhouse-client redis-cli brew apt apt-get rails openssl kill pkill push");

/** 中断后可以放心重跑的命令：装依赖、构建、检查、测试。拿不准就不算 */
export function repeatable(command: string): boolean {
	return unaccounted(command).length === 0 && analyzeCommand(command).length === 0 && !command.split(/[\s;|&()`$"'=]+/).some((w) => ELSEWHERE.has(base(w)));
}
