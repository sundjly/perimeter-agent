/** 证据包与审阅体验的英文，并入 locale-en.js；写法见那里的说明。 */

export const UI_REVIEW_EN = {
};

export const SERVER_REVIEW_EN = {
	"没有开启推送": "Push notifications aren't turned on", "这个部署没有开启活预览": "Live previews aren't turned on in this deployment", "只有待审阅的任务能开活预览": "Only tasks waiting for review can have a live preview", "只有 HTML 方案稿需要打开": "Only HTML mockups need opening",
	"浏览器意外退出": "the browser quit unexpectedly", "浏览器启动超时": "the browser took too long to start", "页面打不开：{0}": "the page wouldn't open: {0}", "页面加载超时": "the page took too long to load", "已中止": "stopped", "截图过大": "the screenshot is too large",
	"工作区内容已经不是送审的那一份": "The workspace no longer matches what was submitted", "这个仓库没有配置预览": "This repo has no preview set up", "策略不放行配置里的预览命令": "Policy blocks the configured preview command",
	"同时最多开 {0} 个预览，请先停掉一个": "Up to {0} previews can run at once. Stop one first.", "预览自己退出了：{0}": "The preview quit on its own: {0}", "没有输出": "no output", "文件太多，没有数完": "too many files to count",
	"不是 PNG": "not a PNG", "不支持的 PNG 格式": "unsupported PNG format", "图片尺寸超出上限": "the image is too large", "PNG 不完整": "the PNG is incomplete", "界面截图": "UI screenshots",
	"端口 {0} 已被占用": "port {0} is already in use", "预览命令退出了：{0}": "the preview command quit: {0}", "等了 {0} 秒还没有应答：{1}": "no response after {0} s: {1}", "预览监听了回环以外的地址，已停掉；请让命令只绑定 127.0.0.1": "the preview listened beyond loopback and was stopped. Make the command bind 127.0.0.1 only.",
	"准备命令失败（退出码 {0}{1}）：{2}": "the setup command failed (exit code {0}{1}): {2}", "{0}没有采到：策略不放行配置里的命令": "{0} not captured: policy blocks the configured command", "性能对比没有做：策略不放行配置里的命令": "Performance not compared: policy blocks the configured command",
	"{0}没有采到：检出失败（{1}）": "{0} not captured: checkout failed ({1})", "性能对比没有做：检出失败（{0}）": "Performance not compared: checkout failed ({0})", "证据没有采全：{0}": "Evidence is incomplete: {0}", "超过总时限": "ran out of time",
	"{0}没有采到：这台机器上没有可用的浏览器": "{0} not captured: no browser is available on this machine", "{0}没有采到：改动后的版本起不来（{1}）": "{0} not captured: the changed version won't start ({1})", "改动后的版本起不来": "The changed version won't start",
	"{0}只有改动后的：改动前的版本起不来（{1}）": "{0} show only the changed version: the original won't start ({1})", "{0}缺一张：{1}改动后{2}": "{0} missing one: {1} after the change{2}", "{0}缺一张：{1}改动前{2}": "{0} missing one: {1} before the change{2}", "截图没有比对成功：{0}": "Screenshots couldn't be compared: {0}",
	"页面 {0} 改动后返回 {1}": "Page {0} returns {1} after the change", "页面 {0} 改动后出现脚本错误：{1}": "Page {0} has a new script error after the change: {1}", "页面 {0} 会访问外部地址，截图时已拦下：{1}": "Page {0} calls outside addresses, blocked while taking screenshots: {1}",
	"改动前后的 {0} 组截图没有可见变化：这次的界面改动可能不在这些页面上": "No visible change across {0} before/after {0|pair|pairs}: this UI change may not show on these pages",
	"── {0}（退出码 {1}）──\n{2}": "── {0} (exit code {1}) ──\n{2}", "命令失败（退出码 {0}{1}）": "the command failed (exit code {0}{1})", "输出里没有找到数值": "no number found in the output", "── {0} ──\n{1}：{2}{3}": "── {0} ──\n{1}: {2}{3}", "目录不存在": "the directory doesn't exist", " 字节": " bytes", "目录 {0} 不存在": "directory {0} doesn't exist",
	"性能对比「{0}」改动后没有结果：{1}": "Performance check “{0}” has no result after the change: {1}", "性能对比「{0}」没有改动前的数：{1}": "Performance check “{0}” has no number from before the change: {1}",
	"性能变差：{0}（{1}%，容差 {2}%）": "Performance got worse: {0} ({1}%, tolerance {2}%)", "性能变差：{0}{1}": "Performance got worse: {0}{1}", "{0} 项性能变差": "{0} performance {0|regression|regressions}",
	"怎么自己验证": "How to check it yourself", "采集证据": "Collect evidence", "不是受支持的浏览器推送地址": "That isn't a supported browser push address", "推送密钥格式不对": "The push keys aren't valid",
	"分解过的需求没有自己的工作区，请打开具体的子任务": "A requirement split into subtasks has no workspace of its own. Open the subtask instead.",
};
