interface Item { id: string; category: string; taskId: string; title: string; ask: string }
export function createFresh(): (items: Item[]) => Item[];
export function describeNotice(items: Item[]): { title: string; body: string; tag: string; route: { view: string; id?: string } }[];
export function createReminders(options: { enabled: () => boolean; go: (route: { view: string; id?: string }) => void }): {
	state(): string | undefined;
	request(): Promise<boolean>;
	update(items: Item[]): void;
};
