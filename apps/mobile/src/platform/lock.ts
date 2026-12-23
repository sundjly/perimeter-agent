import * as Auth from "expo-local-authentication";

/** 这台手机设了锁屏密码、指纹或面容才能开应用锁 */
export const canLock = async (): Promise<boolean> => (await Auth.getEnrolledLevelAsync()) !== Auth.SecurityLevel.NONE;
export const unlock = async (reason: string): Promise<boolean> => (await Auth.authenticateAsync({ promptMessage: reason })).success;
