import { TnaError } from "../db.ts";

/** 请求体与查询串的严格校验：未知字段一律拒绝，错误信息只点名字段、不回显值 */
export type Schema<T> = (value: unknown, path: string) => T;

type Shape = Record<string, Schema<unknown>>;
export type Infer<S extends Shape> =
	& { [K in keyof S as undefined extends ReturnType<S[K]> ? never : K]: ReturnType<S[K]> }
	& { [K in keyof S as undefined extends ReturnType<S[K]> ? K : never]?: Exclude<ReturnType<S[K]>, undefined> };

export function invalid(path: string, why: string): never {
	throw new TnaError("invalid_input", `${path || "请求体"} ${why}`);
}

export const str = (max: number, min = 1): Schema<string> => (v, p) => {
	if (typeof v !== "string") invalid(p, "必须是字符串");
	if (v.length > max) invalid(p, `最长 ${max} 个字符`);
	if (v.trim().length < min) invalid(p, "不能为空");
	if (v.includes("\0")) invalid(p, "含有非法字符");
	return v;
};

export const int = (min: number, max: number): Schema<number> => (v, p) => {
	if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) invalid(p, `必须是 ${min} 到 ${max} 之间的整数`);
	return v as number;
};

export const num = (min: number, max: number): Schema<number> => (v, p) => {
	if (typeof v !== "number" || !(v >= min && v <= max)) invalid(p, `必须是 ${min} 到 ${max} 之间的数`);
	return v;
};

export const bool: Schema<boolean> = (v, p) => (typeof v === "boolean" ? v : invalid(p, "必须是布尔值"));

export const oneOf = <const T extends string>(values: readonly T[]): Schema<T> => (v, p) =>
	(values as readonly unknown[]).includes(v) ? (v as T) : invalid(p, `只能是 ${values.join("、")}`);

export const arr = <T>(item: Schema<T>, max: number): Schema<T[]> => (v, p) => {
	if (!Array.isArray(v) || v.length > max) invalid(p, `必须是不超过 ${max} 项的数组`);
	return v.map((x, i) => item(x, `${p}[${i}]`));
};

export const opt = <T>(item: Schema<T>): Schema<T | undefined> => (v, p) => (v === undefined ? undefined : item(v, p));

export const obj = <S extends Shape>(shape: S): Schema<Infer<S>> => (v, p) => {
	if (v === null || typeof v !== "object" || Array.isArray(v)) invalid(p, "必须是对象");
	const input = v as Record<string, unknown>;
	for (const key of Object.keys(input)) if (!Object.hasOwn(shape, key)) invalid(p, "含有不认识的字段");
	const out: Record<string, unknown> = {};
	for (const [key, schema] of Object.entries(shape)) {
		const value = schema(Object.hasOwn(input, key) ? input[key] : undefined, p ? `${p}.${key}` : key);
		if (value !== undefined) out[key] = value;
	}
	return out as Infer<S>;
};
