/** 只比主次修订号；预发布版不当作更新 */
export function newer(a, b) {
	const parse = (v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
	const [x, y] = [parse(a), parse(String(b).replace(/-.*$/, ""))];
	if (!x || !y) return false;
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
	return false;
}
