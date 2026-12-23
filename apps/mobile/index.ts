import { registerRootComponent } from "expo";
// 后台任务要在应用启动的第一刻就登记好
import "./src/platform/notify";
import App from "./App";

registerRootComponent(App);
