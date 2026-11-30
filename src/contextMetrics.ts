export const contextCategories = [
	'mcpTools', 'systemTools', 'systemPrompt', 'memoryFiles', 'skills', 'mcpInstructions', 'messages',
] as const;

export type ContextCategory = typeof contextCategories[number];
export type ContextItem = { name: string; weight: number };

export interface ContextComposition {
	weights: Partial<Record<ContextCategory, number>>;
	mcpTools?: ContextItem[];
	memoryFiles?: ContextItem[];
}

export interface ContextBreakdown extends ContextComposition {
	reserved: number;
}

export function isContextBreakdown(value: unknown): value is ContextBreakdown {
	if (!value || typeof value !== 'object') return false;
	const { weights, reserved, mcpTools, memoryFiles } = value as Partial<ContextBreakdown>;
	const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
	const items = (entries: unknown) => entries === undefined || Array.isArray(entries) && entries.every((entry: unknown) => {
		if (!entry || typeof entry !== 'object') return false;
		const { name, weight } = entry as Partial<ContextItem>;
		return typeof name === 'string' && Boolean(name.trim()) && count(weight);
	});
	return count(reserved) && Boolean(weights && typeof weights === 'object' && !Array.isArray(weights)
		&& Object.entries(weights).every(([key, weight]) => contextCategories.some(category => category === key) && count(weight)))
		&& items(mcpTools) && items(memoryFiles);
}

/** Assign integer tokens proportionally, keeping every subtotal equal to the reported total. */
export function distributeContextTokens<T>(items: readonly T[], tokens: number, weight: (item: T) => number) {
	const sum = items.reduce((total, item) => total + weight(item), 0);
	if (sum <= 0 || !Number.isSafeInteger(tokens) || tokens <= 0) return [];
	const rows = items.map(item => {
		const quota = weight(item) / sum * tokens;
		const allocated = Math.floor(quota);
		return { item, tokens: allocated, remainder: quota - allocated };
	});
	const unassigned = tokens - rows.reduce((total, row) => total + row.tokens, 0);
	const byRemainder = [...rows].sort((a, b) => b.remainder - a.remainder);
	for (const row of byRemainder.slice(0, unassigned)) row.tokens++;
	return rows.filter(row => row.tokens > 0).map(({ item, tokens }) => ({ item, tokens }));
}
