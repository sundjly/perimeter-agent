import assert from "node:assert/strict";
import { test } from "node:test";
import { createNavigation, isRelay, isTunnel, pairUrl, parseOpen, parseTarget, preferred, privateHost, shown, tidy } from "../src/links.js";

test("只有自己网络里的地址算内网", () => {
	for (const host of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.9", "100.64.0.1", "169.254.1.1", "::1", "[fd7a::1]", "[fe80::1]", "mac.local", "studio", "mac.tail1234.ts.net"]) assert.ok(privateHost(host), host);
	for (const host of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "192.169.0.1", "example.com", "local.example.com", "ts.net.evil.com", "999.1.1.1", "[2001:db8::1]"]) assert.equal(privateHost(host), false, host);
});

test("认得二维码链接、深链和光写的地址", () => {
	assert.deepEqual(parseTarget("http://192.168.1.9:8789/pair#c=ABCDE-FGHJK&u=http%3A%2F%2Fmac.tail1.ts.net%3A8789&n=studio"), { urls: ["http://192.168.1.9:8789", "http://mac.tail1.ts.net:8789"], code: "ABCDE-FGHJK", name: "studio" });
	assert.deepEqual(parseTarget("tna://pair?url=http%3A%2F%2F10.0.0.2%3A8789&code=ABCDE-FGHJK&name=studio"), { urls: ["http://10.0.0.2:8789"], code: "ABCDE-FGHJK", name: "studio" });
	assert.deepEqual(parseTarget(" tna.example.com "), { urls: ["https://tna.example.com"] });
	assert.deepEqual(parseTarget("192.168.1.9:8789"), { urls: ["http://192.168.1.9:8789"] });
	assert.deepEqual(parseTarget("https://tna.example.com/tna/#/inbox"), { urls: ["https://tna.example.com"] });
});

test("带钥匙的链接：内网地址换成加密的走法，中转排最后；钥匙不给人看", () => {
	const k = "A".repeat(43);
	const relay = `relay:https://r.example.com#${k}`;
	const { urls } = parseTarget(`https://r.example.com/pair#c=ABCDE-FGHJK&k=${k}&r=&u=http%3A%2F%2F192.168.1.9%3A8789&u=https%3A%2F%2Ftna.example.com&n=studio`);
	assert.deepEqual(urls, [`e2e:http://192.168.1.9:8789#${k}`, "https://tna.example.com", relay]);
	assert.deepEqual(preferred(urls), ["https://tna.example.com", urls[0], relay]);
	assert.deepEqual(parseTarget(`http://192.168.1.9:8789/pair#c=ABCDE-FGHJK&k=${k}&r=https%3A%2F%2Fr.example.com`).urls, [urls[0], relay]);
	assert.deepEqual(parseTarget(`tna://pair?${new URLSearchParams([["url", urls[0]], ["url", relay], ["code", "ABCDE-FGHJK"]])}`).urls, [urls[0], relay]);
	assert.deepEqual([isTunnel(relay), isRelay(relay), isRelay(urls[0]), isTunnel("relay:https://r.example.com#short"), isTunnel(`relay:https://r.example.com/x#${k}`)], [true, true, false, false, false]);
	assert.deepEqual([shown(relay), shown("https://a.com")], ["https://r.example.com", "https://a.com"]);
	assert.deepEqual(tidy(["http://192.168.1.9:8789", urls[0], urls[0], "https://a.com"]), [urls[0], "https://a.com"]);
	// 中转带来的钥匙不合法就当没有
	assert.deepEqual(parseTarget("https://r.example.com/pair#c=ABCDE-FGHJK&k=bad&r=").urls, ["https://r.example.com"]);
});

test("看不懂的不认，公网明文拒绝", () => {
	for (const bad of ["", "  ", "file:///etc/passwd", "javascript:alert(1)", "tna://open?to=x", "tna://pair", "https://user:pass@example.com", "ftp://10.0.0.1"]) assert.equal(parseTarget(bad), undefined, bad);
	assert.throws(() => parseTarget("http://example.com"), { code: "insecure" });
	// 混着给时只留安全的
	assert.deepEqual(parseTarget("tna://pair?url=http%3A%2F%2Fevil.com&url=https%3A%2F%2Fok.com&code=ABCDE-FGHJK").urls, ["https://ok.com"]);
	assert.equal(parseTarget("https://ok.com/pair#c=%3Cscript%3E").code, undefined);
});

test("出门也通的地址排前面", () => {
	assert.deepEqual(preferred(["http://192.168.1.9:1", "http://100.80.1.2:1", "https://a.com"]), ["https://a.com", "http://100.80.1.2:1", "http://192.168.1.9:1"]);
	assert.equal(pairUrl("https://a.com", { code: "ABCDE-FGHJK", name: "我的 Mac" }), "https://a.com/pair#c=ABCDE-FGHJK&n=%E6%88%91%E7%9A%84+Mac");
});

test("深链只能去站内页面", () => {
	assert.equal(parseOpen("tna://open?to=%23%2Freview%2Ftask_1"), "#/review/task_1");
	assert.equal(parseOpen("tna://open"), "#/inbox");
	for (const bad of ["tna://open?to=https%3A%2F%2Fevil.com", "tna://open?to=%23login%3Dx", "tna://open?to=%23%2F%22%3Balert(1)", "tna://pair", "https://x/open"]) assert.equal(parseOpen(bad), undefined, bad);
});

test("窗口只留在这台服务器上，公司账号登录那一程除外", () => {
	const nav = createNavigation("https://tna.example.com");
	assert.equal(nav.allow("https://tna.example.com/tna/"), true);
	assert.equal(nav.allow("https://evil.com/"), false);
	assert.equal(nav.allow("file:///etc/passwd"), false);
	assert.equal(nav.allow("https://tna.example.com/auth/oidc/login?return=x"), true);
	assert.equal(nav.allow("https://login.idp.com/authorize"), true);
	assert.equal(nav.allow("http://login.idp.com/authorize"), false);
	assert.equal(nav.allow("https://tna.example.com/auth/oidc/callback?code=1"), true);
	assert.equal(nav.allow("https://login.idp.com/again"), false);
});
