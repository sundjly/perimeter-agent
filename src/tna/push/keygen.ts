/** 生成一把 VAPID 私钥：node src/tna/push/keygen.ts。放进环境变量，配置里只写变量名 */
import { generateVapidKey } from "./webpush.ts";

console.log(generateVapidKey());
