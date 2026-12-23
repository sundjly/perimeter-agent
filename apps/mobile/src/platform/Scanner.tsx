import { CameraView, useCameraPermissions } from "expo-camera";
import { useRef } from "react";
import { Linking, View } from "react-native";
import { tr } from "../../../../web/tna/i18n.js";
import { Button, T } from "../ui/kit";

/** 返回 true 表示认得这个码，停止扫描 */
export function Scanner({ onCode }: { onCode: (text: string) => boolean }) {
	const [permission, ask] = useCameraPermissions();
	const taken = useRef(false);
	if (!permission) return <View style={{ height: 280 }} />;
	if (!permission.granted) return (
		<View style={{ gap: 8 }}>
			<Button kind="primary" title={tr`用相机扫码`} onPress={() => void (permission.canAskAgain ? ask() : Linking.openSettings())} />
			{!permission.canAskAgain && <T size={13} tone="muted">{tr`相机权限被关掉了，要到系统设置里打开。也可以在下面手动输入。`}</T>}
		</View>
	);
	return (
		<View style={{ height: 280, borderRadius: 18, overflow: "hidden", backgroundColor: "#000" }} accessible accessibilityLabel={tr`相机，对准电脑上的二维码`}>
			<CameraView style={{ flex: 1 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={({ data }) => { if (!taken.current && onCode(data)) taken.current = true; }} />
		</View>
	);
}
