#!/usr/bin/env bash
# 起一台真的 TNA，在已经开着的模拟器里装好应用走一遍。用法：e2e/run.sh android|ios <安装包> <截图目录>
set -euo pipefail
platform=$1 package=$(realpath "$2")
mkdir -p "$3"
shots=$(realpath "$3")
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
export NODE_NO_WARNINGS=1 MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true MAESTRO_DRIVER_STARTUP_TIMEOUT=180000
stand() { node "$here/../scripts/stand.ts" "$@"; }
stand up "$dir"
trap 'stand down "$dir" || true' EXIT
if [ "$platform" = android ]; then
	# 刚开机时系统桌面常常卡住，「没有响应」的对话框会盖住整个屏幕。不弹它；TNA 自己卡住时会被直接结束，后面的断言照样失败
	adb shell settings put global hide_error_dialogs 1
	# 这个设置不关已经弹出来的：开机时就卡住的那个程序要结束掉，对话框才跟着消失
	for _ in $(seq 20); do
		stuck=$(adb shell dumpsys window windows | grep -oE 'Application Not Responding: [A-Za-z0-9_.]+' | sort -u | sed 's/.*: //' | grep -vx io.github.sundjly.tna || true)
		[ -n "$stuck" ] || break
		echo "没有响应，结束它：$stuck"
		for app in $stuck; do adb shell am force-stop "$app"; done
		sleep 3
	done
	adb install -r "$package"
	for port in $(stand ports "$dir"); do adb reverse "tcp:$port" "tcp:$port"; done
else
	xcrun simctl install booted "$package"
fi
link=$(stand link "$dir")
cd "$shots"
flow() {
	maestro test --env "LINK=$link" --debug-output "$shots/debug" "$here/$1" && return
	# 截图要登录才下得到，日志里也留一份屏幕上有什么
	maestro hierarchy 2>/dev/null | grep -oE '"(text|accessibilityText|title)" ?: ?"[^"]+"' | sort -u | head -80 || true
	node "$here/failure.ts" "$shots/debug" || true
	if [ "$platform" = android ]; then
		adb shell dumpsys webviewupdate | grep -i current || true
		adb logcat -d > logcat.txt || true
		# 应用闪退的堆栈单独有一份
		adb logcat -b crash -d | cut -c1-300 | tail -60 || true
		grep -E " (chromium|cr_|ReactNativeJS|ReactNative|WebView|DEBUG|ActivityManager: (ANR|Process .* has died))|(ActivityManager|ActivityTaskManager|PackageManager|AndroidRuntime).*io.github.sundjly.tna" logcat.txt | cut -c1-400 | tail -60 || true
	else
		xcrun simctl io booted screenshot failed.png || true
		xcrun simctl spawn booted log show --last 5m --predicate 'process == "TNA"' > app.log 2>&1 || true
	fi
	exit 1
}
flow flow.yaml
stand check "$dir" in_review
# 离开家：直连断了，应用自己换到中转
stand away "$dir"
flow away.yaml
