import type { FileReadPage, ToolContext, ToolExecutor, ToolModule, ToolRegistry, ToolResult } from '../types';
import { defineTool, objectSchema } from './defineTool';
import { checkSources, type PendingSource } from './programmaticRead';
import { filePageSchema } from './support/fileToolResults';
import { hostReceipt } from './support/hostReceipt';

// 交付原文与程序汇总分开。批量读取只在整条消息实际送达模型后才产生各文件的读取凭据。
export function readFilesTool(executor: () => ToolExecutor, find: ToolRegistry['find']): ToolModule {
	const tool = defineTool({
		name: 'ReadFiles', isReadOnly: true, effects: ['file-read', 'tool-call', 'outside-vault'],
		description: 'Read up to 16 authorized local text files together before edits or for original text. Use Read for individual ranges. Use run_code for aggregation only.',
		inputSchema: objectSchema({ paths: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 16, uniqueItems: true } }, ['paths']),
		outputSchema: objectSchema({ content: { type: 'string' }, fileReads: { type: 'array', items: filePageSchema } }, ['content', 'fileReads']),
		maxResultSizeChars: 100_000,
		prepare({ paths }, ctx) {
			const sources: PendingSource[] = [];
			const check = () => {
				ctx.checkAccess?.();
				const read = find('Read');
				if (!read || !ctx.permissions.canCallTool(read) || ctx.batchSteering?.aborted) throw new Error('Reading interrupted or no longer authorized.');
				checkSources(ctx, sources);
			};
			return { run: async () => {
				const scope: ToolContext = { ...ctx, callOrigin: 'internal', readFiles: new Map(), allowEvidenceConfirmation: false,
					programmaticRead: true, completion: undefined, programmaticSource: (path, lines, textPath) => {
						sources.push({ absolutePath: path.absolutePath, requestedPath: path.requestedPath, displayPath: path.displayPath, lines, textPath });
					} };
				const limit = Math.max(1, Math.min(8, ctx.programmaticConcurrency ?? 1));
				const engine = executor();
				const pages: FileReadPage[] = [];
				let content = '';
				for (let i = 0; i < paths.length; i += limit) {
					check();
					const calls = paths.slice(i, i + limit).map((file_path, j) =>
						({ id: `${ctx.toolCallId}/${i + j + 1}`, name: 'Read', input: { file_path } }));
					const prepared = calls.length > 1 ? await engine.prepareConcurrentGroup?.(calls, scope) : undefined;
					const rows: ToolResult[] = [];
					if (prepared) rows.push(...await Promise.all(prepared.map(run => run())));
					else for (const call of calls) {
						check();
						rows.push(await engine.execute(call, scope));
					}
					for (const [j, row] of rows.entries()) {
						const page = row.fileRead;
						if (row.isError) throw new Error(`File ${i + j + 1}: ${row.content.slice(0, 300)}`);
						if (!page || page.start !== 0 || page.end !== page.lineCount) {
							throw new Error(`File ${i + j + 1} requires individual Read pages. No batch text was delivered.`);
						}
						if (content) content += '\n\n';
						content += row.content;
						if (content.length > 100_000) throw new Error('Batch too large. Split paths into smaller groups or use run_code for analysis.');
						pages.push(page);
					}
				}
				check();
				if (ctx.completion) ctx.completion.verifyDelivery = check;
				return { content, fileReads: pages };
			} };
		},
		render: result => hostReceipt(result),
	});
	return () => [tool];
}
