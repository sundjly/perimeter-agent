/** 中转网页版的响应头，与 relay/worker.js 里的一致（tests/tna-relay.test.ts 核对）。界面从 blob: 里跑，方案稿要用内联样式。 */
const CSP = "default-src 'none'; script-src 'self' blob:; style-src 'self' blob: 'unsafe-inline'; img-src 'self' blob: data:; media-src blob:; connect-src 'self' wss:; manifest-src 'self' data:; worker-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
export const RELAY_HEADERS: Readonly<Record<string, string>> = {
	"content-security-policy": CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "strict-transport-security": "max-age=31536000", "cache-control": "no-cache",
};
