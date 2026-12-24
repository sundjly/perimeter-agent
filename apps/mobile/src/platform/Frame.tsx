import { useEffect, useRef, useState } from "react";
import { BackHandler, Linking, Platform } from "react-native";
import { WebView } from "react-native-webview";
import type { FramePage } from "../core/frame.ts";

/** page：直连时是地址，经中转时是装好的一页 */
export interface FrameProps { page: string | FramePage; background: string; onMessage: (text: string) => void; onReady: () => void; onError: (reason: string) => void }

const HOST = `window.tnaHost={kind:"phone",platform:${JSON.stringify(Platform.OS)},tell:function(m){window.ReactNativeWebView.postMessage(String(m))}};`;
/** 编辑器一类的链接在手机上没有意义，只放行能打开的 */
const OUTSIDE = /^(https?|mailto):/i;

export function Frame({ page, background, onMessage, onReady, onError }: FrameProps) {
	const view = useRef<WebView<object>>(null);
	const [canGoBack, setCanGoBack] = useState(false);
	const inline = typeof page !== "string";
	const origin = new URL(inline ? page.baseUrl : page).origin;
	// 装好的那一页刷新不出来，也用掉了一次性的码：让外面重开
	const gone = () => { if (inline) onMessage('{"type":"signed-out"}'); else view.current?.reload(); };
	// 安卓的返回键先在网页里退，退到头再离开
	useEffect(() => {
		const sub = BackHandler.addEventListener("hardwareBackPress", () => {
			if (canGoBack) view.current?.goBack();
			return canGoBack;
		});
		return () => sub.remove();
	}, [canGoBack]);
	return (
		<WebView<object>
			ref={view} testID="web" source={inline ? { html: page.html, baseUrl: page.baseUrl } : { uri: page }} style={{ flex: 1, backgroundColor: background }}
			injectedJavaScriptBeforeContentLoaded={`${HOST}true;`}
			onMessage={({ nativeEvent }) => { if (URL.canParse(nativeEvent.url) && new URL(nativeEvent.url).origin === origin) onMessage(nativeEvent.data); }}
			onShouldStartLoadWithRequest={({ url: next, isTopFrame }) => {
				if (isTopFrame === false || next === "about:blank" || (URL.canParse(next) && new URL(next).origin === origin)) return true;
				if (OUTSIDE.test(next)) void Linking.openURL(next).catch(() => {});
				return false;
			}}
			onNavigationStateChange={(state) => setCanGoBack(state.canGoBack && !state.url.includes("/auth/web"))}
			onLoadEnd={inline ? undefined : onReady} onError={({ nativeEvent }) => onError(nativeEvent.description)}
			onHttpError={({ nativeEvent }) => { if (nativeEvent.statusCode >= 500) onError(`HTTP ${nativeEvent.statusCode}`); }}
			onContentProcessDidTerminate={gone} onRenderProcessGone={gone}
			allowsBackForwardNavigationGestures={false} setSupportMultipleWindows={false} allowFileAccess={false} originWhitelist={["http://*", "https://*"]} webviewDebuggingEnabled={__DEV__} pullToRefreshEnabled={!inline}
			// 就是 "normal"。写成文字安卓会闪退：它不换算，原生那边只收数字
			decelerationRate={0.998}
		/>
	);
}
