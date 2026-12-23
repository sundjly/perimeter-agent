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
	adb install -r "$package"
	link=$(stand link "$dir" 10.0.2.2) # 模拟器眼里的宿主机
else
	xcrun simctl install booted "$package"
	link=$(stand link "$dir")
fi
cd "$shots"
if ! maestro test --env "LINK=$link" --debug-output "$shots/debug" "$here/flow.yaml"; then
	if [ "$platform" = android ]; then
		adb exec-out screencap -p > failed.png || true
		adb logcat -d -t 2000 > logcat.txt || true
	else
		xcrun simctl io booted screenshot failed.png || true
		xcrun simctl spawn booted log show --last 5m --predicate 'process == "TNA"' > app.log 2>&1 || true
	fi
	exit 1
fi
stand check "$dir" in_review
