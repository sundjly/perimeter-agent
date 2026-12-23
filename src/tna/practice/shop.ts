/** 练习用的示例仓库，以及练习 agent 分几次写出来的代码。仓库里的内容一律英文，与真实仓库一样。 */

const SUBTOTAL = `/** All amounts are in cents. */
export function subtotal(items) {
	return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}
`;
const APPLY_ONE = `
/** { amount: 500 } takes $5.00 off, { percent: 10 } takes 10% off. */
export function applyCoupon(total, coupon) {
	return coupon.percent ? Math.round(total * (1 - coupon.percent / 100)) : total - coupon.amount;
}
`;
const CART_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCoupon, subtotal } from "../src/cart.js";

const items = [{ price: 1250, quantity: 2 }, { price: 300, quantity: 1 }];

test("adds up the order", () => {
	assert.equal(subtotal(items), 2800);
});

test("takes a coupon off", () => {
	assert.equal(applyCoupon(2800, { amount: 500 }), 2300);
	assert.equal(applyCoupon(2800, { percent: 10 }), 2520);
});
`;
const RECEIPT = `import { subtotal } from "./cart.js";

export const dollars = (cents) => \`$\${(cents / 100).toFixed(2)}\`;

export function receipt(items) {
	const lines = items.map((item) => \`\${item.quantity} x \${item.name}  \${dollars(item.price * item.quantity)}\`);
	return [...lines, \`Total  \${dollars(subtotal(items))}\`].join("\\n");
}
`;
const RECEIPT_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { receipt } from "../src/receipt.js";

test("prints a receipt", () => {
	assert.equal(receipt([{ name: "Mug", price: 1250, quantity: 2 }]), "2 x Mug  $25.00\\nTotal  $25.00");
});
`;
const PACKAGE = `${JSON.stringify({ name: "corner-shop", private: true, type: "module", scripts: { test: "node --test" } }, null, "\t")}\n`;
const CHANGELOG = "# Changelog\n\n## 1.0.0\n\n- First version: cart, coupons and receipts.\n";

export const SHOP: Readonly<Record<string, string>> = {
	"package.json": PACKAGE,
	"README.md": "# Corner shop\n\nA tiny sample project used by the TNA practice run.\n",
	"CHANGELOG.md": CHANGELOG,
	"src/cart.js": SUBTOTAL + APPLY_ONE,
	"src/receipt.js": RECEIPT,
	"test/cart.test.js": CART_TEST,
	"test/receipt.test.js": RECEIPT_TEST,
};

// ───────────────────────────── 叠加优惠券：三次才做对 ─────────────────────────────

const SEVERAL = (body: string): string => `
/** Coupons are applied one after another, in the order the shopper added them. */
export function applyCoupons(total, coupons) {
	return ${body};
}
`;
const STACK_TEST = `
test("combines several coupons", () => {
	assert.equal(applyCoupons(2800, [{ amount: 500 }, { percent: 10 }]), 2070);
	assert.equal(applyCoupons(2800, []), 2800);
});
`;
const FLOOR_TEST = `
test("never goes below zero", () => {
	assert.equal(applyCoupons(1000, [{ amount: 800 }, { amount: 500 }]), 0);
});
`;
const cartTest = (...extra: string[]): string => CART_TEST.replace("{ applyCoupon, subtotal }", "{ applyCoupon, applyCoupons, subtotal }") + extra.join("");

/** 第一次：改名之后忘了还有人在用旧名字，原有的测试会挂 */
export const COUPONS_BROKEN = {
	"src/cart.js": `${SUBTOTAL}
/** Coupons are applied one after another, in the order the shopper added them. */
export function applyCoupons(total, coupons) {
	return coupons.reduce((left, coupon) => (coupon.percent ? Math.round(left * (1 - coupon.percent / 100)) : left - coupon.amount), total);
}
`,
};
/** 第二次：测试全过，但两张大额券能把总价减成负数，测试里没有这种情况 */
export const COUPONS_NEGATIVE = {
	"src/cart.js": SUBTOTAL + APPLY_ONE + SEVERAL("coupons.reduce(applyCoupon, total)"),
	"test/cart.test.js": cartTest(STACK_TEST),
};
export const COUPONS_FIXED = {
	"src/cart.js": SUBTOTAL + APPLY_ONE + SEVERAL("Math.max(0, coupons.reduce(applyCoupon, total))"),
	"test/cart.test.js": cartTest(STACK_TEST, FLOOR_TEST),
};

// ───────────────────────────── 欧元价格：要人选汇率从哪来 ─────────────────────────────

const EURO_RECEIPT = RECEIPT
	.replace('from "./cart.js";\n', 'from "./cart.js";\nimport { euros } from "./rates.js";\n')
	.replace("Total  ${dollars(subtotal(items))}`", "Total  ${dollars(subtotal(items))} (about ${euros(subtotal(items))})`");
const EURO_TEST = RECEIPT_TEST.replace('Total  $25.00");', 'Total  $25.00 (about €23.00)");');
export const EURO_FIXED = {
	"src/rates.js": "/** Fixed on purpose: change it here when the rate moves. */\nexport const EUR_PER_USD = 0.92;\n\nexport const euros = (cents) => `€${((cents * EUR_PER_USD) / 100).toFixed(2)}`;\n",
	"src/receipt.js": EURO_RECEIPT,
	"test/receipt.test.js": EURO_TEST,
};
export const EURO_FILE = {
	"rates.json": '{ "date": "2026-01-02", "EUR": 0.92 }\n',
	"src/rates.js": 'import { readFileSync } from "node:fs";\n\n/** A nightly job replaces rates.json. The receipt still works if the job fails; the rate is just older. */\nconst { EUR } = JSON.parse(readFileSync(new URL("../rates.json", import.meta.url), "utf8"));\n\nexport const euros = (cents) => `€${((cents * EUR) / 100).toFixed(2)}`;\n',
	"src/receipt.js": EURO_RECEIPT,
	"test/receipt.test.js": EURO_TEST,
};

// ───────────────────────────── 更新日志：打标签要人批准 ─────────────────────────────

export const NOTES = {
	"CHANGELOG.md": CHANGELOG.replace("## 1.0.0", "## 1.1.0\n\n- Several coupons can be combined in one order.\n- Receipts show the total in euros as well.\n\n## 1.0.0"),
};
