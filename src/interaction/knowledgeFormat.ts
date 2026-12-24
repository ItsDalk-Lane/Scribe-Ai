export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
	if (bytes < 1024) return Math.round(bytes) + ' B';
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
	if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
	return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GiB';
}

export function formatUsd(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return '$0';
	const digits = cost < 0.001 ? 6 : cost < 0.01 ? 5 : 4;
	return '$' + cost.toFixed(digits).replace(/0+$/u, '').replace(/\.$/u, '');
}

export function formatReviewCost(extractionCost: number | null, embeddingCost: number | null): string | undefined {
	// 任一项缺少费率时不能把未知当成免费，合计保持未知。
	if (extractionCost === null || embeddingCost === null) return undefined;
	return formatUsd(extractionCost + embeddingCost);
}