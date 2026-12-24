/** 从路由表生成 OpenAPI 3.1：请求体与参数直接取自校验器，不会和实现走样。响应结构见 docs/tna/http-api.md */
import { TOKEN_ROUTES } from "../enterprise/tokens.ts";
import type { Route } from "./router.ts";
import { jsonSchemaOf } from "./schema.ts";

export function openApi(routes: readonly Route[], prefix: string): Record<string, unknown> {
	const paths: Record<string, Record<string, unknown>> = {};
	for (const r of routes) {
		const params = [...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => ({ name: m[1]!, in: "path", required: true, schema: { type: "string", maxLength: 256 } }));
		const query = Object.entries(r.query ?? {}).map(([name, schema]) => {
			const { json, optional } = jsonSchemaOf(schema);
			return { name, in: "query", required: !optional, schema: json };
		});
		const scope = TOKEN_ROUTES[`${r.method} ${r.path}`];
		(paths[prefix + r.path.replace(/:([A-Za-z]+)/g, "{$1}")] ??= {})[r.method.toLowerCase()] = {
			operationId: `${r.method.toLowerCase()}${r.path.replace(/[/:.-]+([a-zA-Z])/g, (_, c: string) => c.toUpperCase())}`,
			parameters: [...params, ...query, ...(r.method === "GET" ? [] : [{ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", maxLength: 128 } }])],
			...(r.body ? { requestBody: { required: true, content: { "application/json": { schema: jsonSchemaOf(r.body).json } } } } : {}),
			security: scope ? [{ accessToken: [scope] }, { session: [] }] : [{ session: [] }],
			responses: { 200: { description: "OK" }, default: { $ref: "#/components/responses/Error" } },
		};
	}
	return {
		openapi: "3.1.0",
		info: { title: "TNA", version: "1.0.0" },
		paths,
		components: {
			securitySchemes: { accessToken: { type: "http", scheme: "bearer", bearerFormat: "tna_tok" }, session: { type: "apiKey", in: "cookie", name: "__Host-perimeter_session" } },
			responses: { Error: { description: "Error", content: { "application/json": { schema: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } }, required: ["code", "message"] } }, required: ["error"] } } } } },
		},
	};
}
