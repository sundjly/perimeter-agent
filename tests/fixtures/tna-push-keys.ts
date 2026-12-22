/** 测试专用的 VAPID 公钥：每次现生成，不把密钥写进仓库 */
import { createECDH } from "node:crypto";

const ecdh = createECDH("prime256v1");
export const VapidKeys = { publicKey: ecdh.generateKeys().toString("base64url") };
