/** 假沙箱里的网络：host.docker.internal 指到本机回环，但只有策略放行过的端口连得上；直接连回环一律不通 */
const net = require("node:net");
const allowed = new Set((process.env.FAKE_SBX_ALLOW ?? "").split(",").filter(Boolean));
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
	const options = Array.isArray(args[0]) ? args[0][0] : args[0];
	if (options && typeof options === "object" && options.port) {
		const { host, port } = options;
		if (host !== "host.docker.internal" || !allowed.has(`localhost:${port}`)) {
			process.nextTick(() => this.destroy(new Error(`sandbox: ${host}:${port} blocked by policy`)));
			return this;
		}
		options.host = "127.0.0.1";
	}
	return connect.apply(this, args);
};
