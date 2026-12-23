export const canLock = async (): Promise<boolean> => false;
export const unlock = async (_reason: string): Promise<boolean> => true;
