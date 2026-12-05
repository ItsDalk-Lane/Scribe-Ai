export function formatUiText(template: string, values: Record<string, string | number>): string {
	return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (slot, name: string) =>
		Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : slot);
}
