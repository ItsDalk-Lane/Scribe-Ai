const markerPrefix = '<!--scribe-memory-v2:';

export function memoryV2ReceiptMarker(tool: 'SearchMemory' | 'WriteMemory', token: string): string {
	return `${markerPrefix}${tool === 'SearchMemory' ? 'r' : 'w'}:${token}-->`;
}

export function parseMemoryV2ReceiptMarker(content: string): { tool: 'SearchMemory' | 'WriteMemory'; token: string } | undefined {
	if (!content.startsWith(markerPrefix) || !content.endsWith('-->')) return undefined;
	const match = /^<!--scribe-memory-v2:([rw]):([A-Za-z][A-Za-z0-9_-]{0,63})-->$/u.exec(content);
	if (!match) return undefined;
	return { tool: match[1] === 'r' ? 'SearchMemory' : 'WriteMemory', token: match[2]! };
}
