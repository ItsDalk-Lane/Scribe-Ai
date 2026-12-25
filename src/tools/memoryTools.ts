import type { ToolModule } from '../types';
import { defineTool, objectSchema, textOutput } from './defineTool';
import { searchMemoryV2, memoryWriteV2 } from './memoryV2Tools';
import { registerModule } from './toolRegistry';
import { nonEmptyText } from './support/toolInput';

const text = { type: 'string' } as const;

const searchChatHistory = defineTool({
	name: 'SearchChatHistory',
	isReadOnly: true,
	effects: ['history-read'],
	concurrentSafe: true,
	isVisible: ({ historySearch }) => Boolean(historySearch),
	description: 'Recover details after compaction by searching original user messages, replies and command results in this chat. Results include turn and message positions, plus working directories and exit codes for commands. Separate terms with spaces and page with nextOffset.',
	inputSchema: objectSchema({ query: text, offset: { type: 'integer', minimum: 0 } }, ['query']),
	...textOutput,
	prepare(input, ctx) {
		const query = nonEmptyText(input.query, 'query').trim();
		const offset = input.offset ?? 0;
		if (query.length > 160 || !Number.isSafeInteger(offset)) {
			throw new Error('Supply a bounded query and valid page position.');
		}
		if (!ctx.historySearch || ctx.sideChat || ctx.subagentId || ctx.task.request.intent || !ctx.permissions.canSendOutbound()) {
			throw new Error('This task cannot search original chat records.');
		}
		return { run: () => ctx.historySearch!(query, offset) };
	},
});

export function createMemoryTools(runtime?: () => import('../orchestration/memoryV2/runtime').MemoryPipeline): ToolModule {
	return registerModule('standard', () => {
		return (runtime?.() ?? 'v2') === 'v2'
			? [searchChatHistory, searchMemoryV2, memoryWriteV2]
			: [searchChatHistory];
	}, { exemption: 'memory-write' });
}

export const memoryTools: ToolModule = createMemoryTools();
