import { useEffect, useRef, useState } from "react";
import { BackHandler, Linking, Platform } from "react-native";
import { WebView } from "react-native-webview";

export interface FrameProps { url: string; background: string; onMessage: (text: string) => void; onReady: () => void; onError: (reason: string) => void }

/** 编辑器一类的链接在手机上没有意义，只放行能打开的 */
const OUTSIDE = /^(https?|mailto):/i;

export function Frame({ url, background, onMessage, onReady, onError }: FrameProps) {
	const view = useRef<WebView<object>>(null);
	const [canGoBack, setCanGoBack] = useState(false);
	const origin = new URL(url).origin;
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
			ref={view} testID="web" source={{ uri: url }} style={{ flex: 1, backgroundColor: background }}
			injectedJavaScriptBeforeContentLoaded={`window.tnaHost={kind:"phone",platform:${JSON.stringify(Platform.OS)},tell:function(m){window.ReactNativeWebView.postMessage(String(m))}};true;`}
			onMessage={({ nativeEvent }) => { if (URL.canParse(nativeEvent.url) && new URL(nativeEvent.url).origin === origin) onMessage(nativeEvent.data); }}
			onShouldStartLoadWithRequest={({ url: next, isTopFrame }) => {
				if (isTopFrame === false || next === "about:blank" || (URL.canParse(next) && new URL(next).origin === origin)) return true;
				if (OUTSIDE.test(next)) void Linking.openURL(next).catch(() => {});
				return false;
			}}
			onNavigationStateChange={(state) => setCanGoBack(state.canGoBack && !state.url.includes("/auth/web"))}
			onLoadEnd={onReady} onError={({ nativeEvent }) => onError(nativeEvent.description)}
			onHttpError={({ nativeEvent }) => { if (nativeEvent.statusCode >= 500) onError(`HTTP ${nativeEvent.statusCode}`); }}
			onContentProcessDidTerminate={() => view.current?.reload()} onRenderProcessGone={() => view.current?.reload()}
			allowsBackForwardNavigationGestures={false} setSupportMultipleWindows={false} allowFileAccess={false} originWhitelist={["http://*", "https://*"]} webviewDebuggingEnabled={__DEV__} pullToRefreshEnabled decelerationRate="normal"
		/>
	);
}
