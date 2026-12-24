import type { ExpoConfig } from "expo/config";
import pkg from "./package.json";

const ID = "io.github.sundjly.tna";
/** 推送要 Expo 项目编号；没给时应用照常能用，提醒改由手机自己定时查 */
const projectId = process.env.TNA_EXPO_PROJECT_ID;
/** 商店要求每次上传都递增；自己编译不用管 */
const build = Number(process.env.TNA_BUILD_NUMBER) || 1;
const googleServices = process.env.GOOGLE_SERVICES_JSON;

const config: ExpoConfig = {
	name: "TNA",
	slug: "tna",
	// 苹果只认 1.2.3 这样的版本号
	version: pkg.version.replace(/-.*$/, ""),
	scheme: "tna",
	orientation: "default",
	icon: "./assets/icon.png",
	userInterfaceStyle: "automatic",
	ios: {
		bundleIdentifier: ID,
		buildNumber: String(build),
		...(process.env.APPLE_TEAM_ID ? { appleTeamId: process.env.APPLE_TEAM_ID } : {}),
		supportsTablet: true,
		config: { usesNonExemptEncryption: false },
		infoPlist: {
			// 自托管：服务器常在局域网或 Tailscale 里，没有证书。应用自己只放行这两类明文地址，公网一律 https
			NSAppTransportSecurity: { NSAllowsArbitraryLoads: true },
			NSLocalNetworkUsageDescription: "TNA connects to the TNA server on your computer.",
		},
	},
	android: {
		package: ID,
		versionCode: build,
		adaptiveIcon: { foregroundImage: "./assets/android-foreground.png", monochromeImage: "./assets/android-foreground.png", backgroundColor: "#1b1b1f" },
		...(googleServices ? { googleServicesFile: googleServices } : {}),
		blockedPermissions: ["android.permission.RECORD_AUDIO", "android.permission.SYSTEM_ALERT_WINDOW", "android.permission.READ_EXTERNAL_STORAGE", "android.permission.WRITE_EXTERNAL_STORAGE"],
		// 凭证与缓存不进云备份：换手机要重新配对
		allowBackup: false,
	},
	web: { bundler: "metro", output: "single" },
	plugins: [
		"expo-secure-store",
		"expo-localization",
		"expo-background-task",
		["expo-camera", { cameraPermission: "TNA uses the camera to scan the pairing code on your computer.", recordAudioAndroid: false, microphonePermission: false }],
		["expo-local-authentication", { faceIDPermission: "Unlock TNA with Face ID." }],
		["expo-notifications", { icon: "./assets/notification.png", color: "#1b1b1f", defaultChannel: "default" }],
		["expo-splash-screen", { image: "./assets/splash.png", imageWidth: 96, backgroundColor: "#f7f7f9", dark: { image: "./assets/splash.png", backgroundColor: "#17171b" } }],
		["expo-build-properties", { android: { usesCleartextTraffic: true } }],
		["expo-sharing", { ios: { enabled: true, activationRule: { supportsText: true, supportsWebUrlWithMaxCount: 1, supportsWebPageWithMaxCount: 1 } }, android: { enabled: true, singleShareMimeTypes: ["text/plain"] } }],
	],
	extra: { ...(projectId ? { eas: { projectId } } : {}) },
};
export default config;
