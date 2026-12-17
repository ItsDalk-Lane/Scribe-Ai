import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { assertViewFragment, ensureConversationViewDirectory } from '../orchestration/storage/interactiveViews';
import { safeResourcePath } from '../skills/library/vaultAdapter';
import { conversationIdPattern } from '../orchestration/storage/paths';
import type { ProgrammaticReadPage, ToolContext, ToolExecutor, ToolModule, ToolRegistry } from '../types';
import { fileToolInput, prepareFileChange, requiredText } from './support/fileAccess';
import { checkedLines, checkedProgramCitations, programmaticReadName, scopedProgramTools } from './programmaticRead';
import { runNodeAppBackend } from './support/nodeAppBackend';
import { deferredInvokeName } from './deferredTools';
import { toolAbsolutePath } from './support/pathUtils';

export const skillAppName = 'OpenSkillApp';

interface AppCapability { alias: string; tool: string; server?: string }

function parseApp(raw: string) {
	if (Buffer.byteLength(raw) > 8_000) throw new Error('轻应用清单过大。');
	const app = fileToolInput(JSON.parse(raw), ['format', 'version', 'title', 'view', 'backend', 'runtime', 'tools']);
	const version = requiredText(app, 'version');
	const title = requiredText(app, 'title');
	const view = requiredText(app, 'view');
	const backend = app.backend === undefined ? undefined : requiredText(app, 'backend');
	const node = app.format === 2 && app.runtime === 'node';
	if ((!node && (app.format !== 1 || app.runtime !== undefined || app.tools !== undefined))
		|| !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version) || title.length > 100 || /\p{Cc}/u.test(title)
		|| !safeResourcePath(view) || !view.endsWith('.html') || node && !backend
		|| backend && (!safeResourcePath(backend) || !(node ? /\.c?js$/u.test(backend) : backend.endsWith('.js')))) {
		throw new Error('轻应用清单的格式、版本或资源路径无效。');
	}
	const tools: AppCapability[] = [];
	if (app.tools !== undefined) {
		if (!Array.isArray(app.tools) || app.tools.length > 16) throw new Error('轻应用最多声明 16 项工具。');
		for (const raw of app.tools as unknown[]) {
			const entry = fileToolInput(raw, ['alias', 'tool', 'server']);
			const alias = requiredText(entry, 'alias');
			const tool = requiredText(entry, 'tool');
			const server = entry.server === undefined ? undefined : requiredText(entry, 'server');
			if (!/^[a-zA-Z][\w-]{0,47}$/u.test(alias) || tools.some(item => item.alias === alias) || tool.length > 128
				|| server !== undefined && server.length > 128 || !server && !scopedProgramTools.some(name => name === tool)) {
				throw new Error('轻应用工具的名称、来源或声明无效。');
			}
			tools.push({ alias, tool, server });
		}
	}
	return { version, title, view, backend, node, tools };
}

async function nodeData(code: string, input: unknown, tools: AppCapability[], ctx: ToolContext, executor: ToolExecutor,
	find: ToolRegistry['find'], verify: () => Promise<void>, directory: string): Promise<string> {
	if (Buffer.byteLength(code) > 20_000) throw new Error('轻应用后端超过 20 KB。');
	const sources = new Map<number, ReturnType<typeof checkedLines>>();
	let calls = 0;
	const allowed = ctx.permissions.canCallTool.bind(ctx.permissions);
	const outcome = await runNodeAppBackend(code, input, tools.map(({ alias }) => alias), async (alias, args, signal) => {
		await verify();
		signal.throwIfAborted();
		const id = `${ctx.toolCallId ?? skillAppName}/app-${++calls}`;
		const { tool, server } = tools.find(entry => entry.alias === alias)!;
		const scoped: ToolContext = { ...ctx, signal, programmaticRead: true, allowEvidenceConfirmation: false, readFiles: new Map() };
		if (server) {
			const mcp = ctx.mcpRun;
			const remote = mcp?.resolveAppTool(server, tool, allowed);
			if (!mcp || !remote) return { ok: false, content: '上游工具未连接或当前任务未获准使用。' };
			scoped.mcpRun = { ...mcp, resolve: (name, visible) => {
				const live = mcp.resolveAppTool(server, tool, visible);
				return name === remote.name && live?.mcp.binding === remote.mcp.binding ? live : undefined;
			} };
			const result = await executor.execute({ id, name: deferredInvokeName, input: { name: remote.name, arguments: args } }, scoped);
			return { ok: !result.isError, content: result.content.slice(0, 10_000) };
		}
		const builtin = find(tool);
		if (!builtin?.isReadOnly || builtin.mcp || builtin.destructive || !allowed(builtin) || !(builtin.isVisible?.(scoped) ?? true)) {
			return { ok: false, content: '当前任务未获准执行这项只读操作。' };
		}
		let page: ProgrammaticReadPage | undefined;
		const result = await executor.execute({ id, name: tool, input: args }, {
			...scoped, approve: undefined, programmaticReadPage: value => { page = value; },
		});
		if (result.isError || tool !== 'Read') return { ok: !result.isError, content: result.content.slice(0, 10_000) };
		const receipt = checkedLines(result, String(args.file_path), page);
		sources.set(calls, receipt);
		return { ok: true, source: calls, path: receipt.path, nextOffset: page?.nextOffset,
			...(page?.partial && { partial: true }), lines: Array.from(receipt.lines, ([line, text]) => ({ line, text })) };
	}, ctx.signal, directory);
	const envelope = outcome && typeof outcome === 'object' && Object.prototype.hasOwnProperty.call(outcome, 'result')
		? fileToolInput(outcome, ['result', 'citations']) : { result: outcome };
	const citations = checkedProgramCitations(envelope.citations ?? [], sources);
	const result = JSON.stringify({ result: envelope.result, citations, toolCalls: calls });
	if (Buffer.byteLength(result) > 16_000) throw new Error('轻应用回传超过 16 KB，请只保留必要数据和出处。');
	return result;
}

export function skillAppTool(executor: () => ToolExecutor, find: ToolRegistry['find']): ToolModule {
	return () => [{
		name: skillAppName, isReadOnly: false,
		description: '打开用户本轮点选的已安装轻应用。按版本清单调用其隔离的 JavaScript 或 Node 后端，宿主复核已声明的工具与权限，再创建当前聊天的交互视图。成功后原样使用返回的视图引用。',
		inputSchema: { type: 'object', properties: { skill: { type: 'string' }, data: { type: 'object', additionalProperties: true } },
			required: ['skill'], additionalProperties: false },
		isVisible: ctx => !ctx.sideChat && !ctx.subagentId && !ctx.task.request.intent && ctx.task.request.conversationKind !== 'dialog',
		async prepare(raw, ctx) {
			const { sideChat, subagentId, skillRun, task, signal } = ctx;
			if (sideChat || subagentId || task.request.intent || task.request.conversationKind === 'dialog' || !skillRun?.canUse(skillAppName)
				|| !conversationIdPattern.test(task.request.conversationId)) throw new Error('当前聊天无法打开轻应用。');
			const args = fileToolInput(raw, ['skill', 'data']);
			const id = requiredText(args, 'skill');
			const input = JSON.stringify(args.data ?? {});
			if (Buffer.byteLength(input) > 4_000) throw new Error('轻应用输入超过 4 KB。');
			const manifest = await skillRun.appAsset(id, 'scribe-app.json');
			const app = parseApp(manifest);
			const fragment = await skillRun.appAsset(id, app.view);
			assertViewFragment(fragment);
			const backend = app.backend ? await skillRun.appAsset(id, app.backend) : undefined;
			const verify = async () => {
				if (await skillRun.appAsset(id, 'scribe-app.json') !== manifest || await skillRun.appAsset(id, app.view) !== fragment
					|| app.backend && await skillRun.appAsset(id, app.backend) !== backend) throw new Error('轻应用版本已变化，请重新打开。');
			};
			const root = ctx.vaultRoot ?? ctx.cwd;
			const dir = () => ensureConversationViewDirectory(root, task.request.conversationId);
			let directory: string | undefined;
			let data = input;
			if (app.node && backend !== undefined) {
				await verify();
				directory = await dir();
				data = await nodeData(backend, args.data ?? {}, app.tools, ctx, executor(), find, verify, toolAbsolutePath(root, directory));
			} else if (backend) {
				const result = await executor().execute({ id: `${ctx.toolCallId}/app-data`, name: programmaticReadName,
					input: { code: `const input = JSON.parse(${JSON.stringify(input)});\n${backend}` } }, { ...ctx, approve: undefined });
				if (result.isError) throw new Error(result.content);
				data = result.content;
			}
			signal.throwIfAborted();
			const html = `<script type="application/json" id="scribe-app-data">${data.replaceAll('<', '\\u003c')}</script>\n${fragment}`;
			assertViewFragment(html);
			const preview = backend === undefined ? '' : '\n后端已交付的数据和出处：\n' + data;
			const reference = `${directory ?? await dir()}/${randomUUID()}.html`;
			const scope: ToolContext = { ...ctx, async beforeFileCommit() {
				await ctx.beforeFileCommit?.();
				await verify();
			} };
			const prepared = await prepareFileChange(scope, toolAbsolutePath(root, reference), () => html, { allowMissing: true });
			return { ...prepared, async run() {
				const receipt = await prepared.run();
				const content = `已打开 ${app.title} ${app.version}。\n::visualize${JSON.stringify({ path: reference, title: app.title })}${preview}`;
				return typeof receipt === 'string' ? content : { ...receipt, content };
			} };
		},
	}];
}
