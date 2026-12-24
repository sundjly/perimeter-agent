/** 把命令行变成一次接口调用：旗标从接口的校验结构生成，类型不对当场说清楚。 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type JsonSchema, jsonSchemaOf } from "../api/schema.ts";
import { apiRoutes } from "./api-spec.ts";
import { AUTOMATIC, type Command } from "./commands.ts";

/** 用法不对；退出码 2 */
export class UsageError extends Error {}

export interface Field { name: string; flag: string; at: "path" | "query" | "body"; json: JsonSchema; required: boolean }
export interface Call { params: Record<string, string>; query: Record<string, string>; body: Record<string, unknown> }
export interface Globals { json: boolean; out?: string; yes: boolean; [flag: string]: string | boolean | undefined }

const kebab = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

export function fieldsOf(command: Command): Field[] {
	const route = command.route === undefined ? undefined : apiRoutes().get(command.route);
	if (!route) return [];
	const body = (route.body ? jsonSchemaOf(route.body).json : {}) as { properties?: Record<string, JsonSchema>; required?: string[] };
	return [
		...[...route.path.matchAll(/:([A-Za-z]+)/g)].map(([, name = ""]) => ({ name, flag: kebab(name), at: "path" as const, json: { type: "string" }, required: true })),
		...Object.entries(route.query ?? {}).map(([name, schema]) => ({ name, flag: kebab(name), at: "query" as const, json: jsonSchemaOf(schema).json, required: !jsonSchemaOf(schema).optional })),
		...Object.entries(body.properties ?? {}).map(([name, json]) => ({ name, flag: kebab(name), at: "body" as const, json, required: body.required?.includes(name) ?? false })),
	];
}

const plain = (json: JsonSchema): boolean => json.type === "string" || json.type === "integer" || json.type === "number";
/** 长文本与 JSON 都可以从文件读，`-` 是标准输入 */
const fromFile = (f: Field): boolean => f.at === "body" && f.json.type !== "boolean" && f.json.enum === undefined && (!plain(f.json) || f.json.type === "string");

export function typeName(json: JsonSchema): string {
	if (Array.isArray(json.enum)) return json.enum.join("|");
	if (json.type === "array") return plain(json.items as JsonSchema) ? typeName(json.items as JsonSchema) : "json";
	return json.type === "string" ? "text" : json.type === "integer" || json.type === "number" ? "number" : json.type === "boolean" ? "" : "json";
}

function parseJson(text: string, flag: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new UsageError(`${flag} 要的是 JSON`);
	}
}

function convert(text: string, json: JsonSchema, flag: string): unknown {
	if (Array.isArray(json.enum)) {
		if (!json.enum.includes(text)) throw new UsageError(`${flag} 只能是 ${json.enum.join("、")}`);
		return text;
	}
	if (json.type === "string") return text;
	if (json.type === "integer" || json.type === "number") {
		const n = Number(text);
		if (text.trim() === "" || !Number.isFinite(n) || (json.type === "integer" && !Number.isInteger(n))) throw new UsageError(`${flag} 要的是数字`);
		return n;
	}
	return parseJson(text, flag);
}

export const readInput = (path: string): string => {
	try {
		return readFileSync(path === "-" ? 0 : path, "utf8");
	} catch {
		throw new UsageError(`读不到文件：${path}`);
	}
};

const GLOBAL = { json: { type: "boolean" }, out: { type: "string" }, yes: { type: "boolean", short: "y" }, data: { type: "string" }, help: { type: "boolean", short: "h" } } as const;

export function usage(command: Command): string {
	return ["tna", command.name, ...command.args.map((a) => `${a.required ? "<" : "["}${kebab(a.field)}${a.rest ? "..." : ""}${a.required ? ">" : "]"}`)].join(" ");
}

/** extra：这条命令自己加的旗标；multiple 的可以重复给，收成一行一个 */
export function parseCall(command: Command, argv: string[], extra: Record<string, { type: "string" | "boolean"; multiple?: true }> = {}): Call & { globals: Globals; given: ReadonlySet<string> } {
	const fields = fieldsOf(command);
	const positional = new Set(command.args.map((a) => a.field));
	const flagged = fields.filter((f) => !positional.has(f.name));
	const options: Record<string, { type: "string" | "boolean"; multiple?: boolean; short?: string }> = { ...GLOBAL, ...extra };
	for (const f of flagged) options[f.flag] = f.json.type === "boolean" ? { type: "boolean" } : f.json.type === "array" ? { type: "string", multiple: true } : { type: "string" };
	for (const f of fields) if (fromFile(f)) options[`${f.flag}-file`] = { type: "string" };
	const { tokens } = parseArgs({ args: argv, options, allowPositionals: true, strict: false, tokens: true });
	const texts: string[] = [];
	const values: Record<string, (string | boolean)[]> = {};
	for (const token of tokens) {
		if (token.kind === "positional") texts.push(token.value);
		if (token.kind !== "option") continue;
		const negated = token.name.startsWith("no-") && !options[token.name];
		const name = negated ? token.name.slice(3) : token.name;
		const option = options[name];
		if (!option || (negated && option.type !== "boolean")) throw new UsageError(`${command.name} 不认识 ${token.rawName}；可以用的有 ${Object.keys(options).map((o) => `--${o}`).join(" ")}`);
		if (option.type === "string" && token.value === undefined) throw new UsageError(`${token.rawName} 后面要跟一个值`);
		if (option.type === "boolean" && token.value !== undefined) throw new UsageError(`${token.rawName} 不带值`);
		(values[name] ??= []).push(token.value ?? !negated);
	}

	const call: Call = { params: {}, query: {}, body: {} };
	const data = values.data?.at(-1);
	if (typeof data === "string") {
		const parsed = parseJson(data.startsWith("@") ? readInput(data.slice(1)) : data === "-" ? readInput(data) : data, "--data");
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new UsageError("--data 要的是 JSON 对象");
		Object.assign(call.body, parsed);
	}
	const given = new Set(Object.keys(call.body));
	const put = (f: Field, value: unknown) => {
		given.add(f.name);
		if (f.at === "body") call.body[f.name] = value;
		else call[f.at === "path" ? "params" : "query"][f.name] = String(value);
	};
	const byName = new Map(fields.map((f) => [f.name, f]));
	for (const arg of command.args) {
		const text = arg.rest ? texts.splice(0).join(" ") : texts.shift();
		const field = byName.get(arg.field);
		if (text) put(field ?? { name: arg.field, flag: arg.field, at: "path", json: {}, required: false }, field ? convert(text, field.json, `<${kebab(arg.field)}>`) : text);
	}
	if (texts.length) throw new UsageError(`多出来的参数：${texts.join(" ")}\n用法：${usage(command)}`);
	for (const f of fields) {
		const flag = `--${f.flag}`;
		const file = values[`${f.flag}-file`]?.at(-1);
		if (typeof file === "string" && fromFile(f)) put(f, f.json.type === "string" ? readInput(file) : parseJson(readInput(file), `${flag}-file`));
		const list = positional.has(f.name) ? undefined : values[f.flag];
		if (!list) continue;
		if (f.json.type === "boolean") put(f, list.at(-1));
		else if (f.json.type !== "array") put(f, convert(String(list.at(-1)), f.at === "query" && !Array.isArray(f.json.enum) ? { type: "string" } : f.json, flag));
		else {
			const items = f.json.items as JsonSchema;
			// 固定的几个取值可以用逗号连着写；自由文字里可能本来就有逗号，只能重复给
			const parts = Array.isArray(items.enum) ? list.flatMap((v) => String(v).split(",")) : list;
			put(f, parts.flatMap((v) => (plain(items) ? [convert(String(v), items, flag)] : parseJson(String(v), flag))));
		}
	}
	const globals: Globals = { json: values.json?.at(-1) === true, yes: values.yes?.at(-1) === true };
	const out = values.out?.at(-1);
	if (typeof out === "string") globals.out = out;
	for (const name of [...Object.keys(extra), "help"]) if (values[name]) globals[name] = extra[name]?.multiple ? values[name].join("\n") : values[name].at(-1);
	return { ...call, globals, given };
}

/** 交给接口之前再查缺什么：有些字段由具体命令补上 */
export function requireAll(command: Command, call: Call): void {
	const missing = fieldsOf(command).filter((f) => f.required && !AUTOMATIC.has(f.name) && !Object.hasOwn(f.at === "body" ? call.body : f.at === "query" ? call.query : call.params, f.name));
	if (!missing.length) return;
	const positional = new Set(command.args.map((a) => a.field));
	throw new UsageError(`还缺 ${missing.map((f) => (positional.has(f.name) ? `<${f.flag}>` : `--${f.flag}${typeName(f.json) ? ` <${typeName(f.json)}>` : ""}`)).join("、")}\n用法：${usage(command)}`);
}
