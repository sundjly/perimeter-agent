/** 标签、翻译、收件箱规则和配对链接的解析都直接用网页端与桌面端那一份，不另抄。 */
const { getDefaultConfig } = require("expo/metro-config");
const { join } = require("node:path");

const config = getDefaultConfig(__dirname);
const root = join(__dirname, "../..");
config.watchFolders = [join(root, "web/tna"), join(root, "apps/desktop/src")];
// 那些目录里没有依赖，统一从这里找
config.resolver.nodeModulesPaths = [join(__dirname, "node_modules")];
module.exports = config;
