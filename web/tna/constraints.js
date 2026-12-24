/**
 * 契约约束里哪几条能对着改动核对。服务端提交时核对、确认契约时给人看分类，用的是同一份判断。
 * 只认说得清的写法：有一处认不出，整条就只当给 agent 的提示，宁可不核对也不猜。
 */

/** 不带路径也指得明白的几样东西 */
const NOUNS = [
	[/^(change ?log|更新日志|变更日志)$/i, ["CHANGELOG*"]],
	[/^readme$/i, ["README*"]],
	[/^(tests?|测试|测试代码)$/i, ["**/test/**", "**/tests/**", "**/__tests__/**", "*.test.*", "*.spec.*", "*_test.*", "test_*.py"]],
	[/^(docs|documentation|文档)$/i, ["docs/**", "*.md", "*.mdx", "*.rst"]],
];
const FILES = /^(Makefile|Dockerfile|LICENSE|Gemfile|Procfile|Jenkinsfile)$/;

function paths(list) {
	const out = [];
	for (const raw of list.split(/\s*(?:、|，|,|\band\b|和|与|以及)\s*/i)) {
		const item = raw.replace(/[`'"「」“”]/g, "").replace(/^the\s+/i, "").replace(/\s*(files?|directory|folder|这?个?文件|目录)$/i, "").replace(/\s*(下面?的?(代码|内容|文件)?|里的(代码|内容))$/, "").trim();
		const noun = NOUNS.find(([re]) => re.test(item));
		if (noun) out.push(...noun[1]);
		else if (/^([\w.-]+:)?[\w.@*/-]+$/.test(item) && (item.includes("/") || /\.\w{1,8}$/.test(item) || item.includes("*") || FILES.test(item))) out.push(item);
		else return undefined;
	}
	return out.length ? out : undefined;
}

const NO_DEPS = [
	/^(不|不要|不得|不能|禁止)(再)?(新增|增加|引入|添加|加)(任何)?(新的?)?(第三方的?)?依赖$/,
	/^(add )?no new (third[- ]party )?dependenc(y|ies)$/i,
	/^(do not|don't|never) (add|introduce) (any )?(new )?(third[- ]party )?dependenc(y|ies)$/i,
];
const ONLY = [
	/^(?:本次|这次)?(?:只|仅)(?:能|可以|允许)?(?:改动|修改|改)\s*(.+)$/,
	/^only\s+(?:change|modify|edit|touch)\s+(.+)$/i,
	/^(?:change|modify|edit|touch)\s+only\s+(.+)$/i,
	/^only\s+(.+?)\s+(?:may |can |should |will |must )?changes?$/i,
];
const NEVER = [
	/^(?:不|不要|不得|不能|禁止|别)(?:改动|修改|改|动|碰)\s*(.+)$/,
	/^(.+?)\s*(?:保持)?不(?:变|改|动)$/,
	/^(?:do not|don't|never)\s+(?:change|modify|edit|touch)\s+(.+)$/i,
	/^no changes? to\s+(.+)$/i,
	/^(.+?)\s+(?:(?:must|should)\s+)?(?:(?:stays?|remains?|is|are)\s+)?unchanged$/i,
];

/** 返回 undefined = 只是提示，系统核对不了 */
export function parseConstraint(text) {
	const line = String(text).trim().replace(/[。.!！;；]+$/, "");
	if (NO_DEPS.some((re) => re.test(line))) return { rule: "no_deps", paths: [] };
	for (const [rule, forms] of [["only", ONLY], ["never", NEVER]]) {
		for (const re of forms) {
			const found = re.exec(line);
			const named = found && paths(found[1]);
			if (named) return { rule, paths: named };
		}
	}
	return undefined;
}
