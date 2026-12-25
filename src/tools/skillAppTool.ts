import { registerModule } from './toolRegistry';
import { toolMetadata } from './toolMetadata';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { assertViewFragment, ensureConversationViewDirectory } from '../orchestration/storage/interactiveViews';
import { safeResourcePath } from '../skills/library/vaultAdapter';
import { conversationIdPattern } from '../orchestration/storage/paths';
import type { ProgrammaticReadPage, ToolContext, ToolExecutor, ToolModule, ToolRegistry } from '../types';
import { defineTool, objectSchema, omitUnsetOptions } from './defineTool';
import { fileChangeOutput } from './support/fileToolResults';
import { fileFieldError, prepareFileMutation } from './support/fileAccess';
import { inputObject, nonEmptyText, requiredText } from './support/toolInput';
import { checkedLines, checkedProgramCitations, programmaticReadName, scopedProgramTools } from './programmaticRead';
import { runNodeAppBackend } from './support/nodeAppBackend';
import { deferredInvokeName } from './deferredTools';
import { toolAbsolutePath } from './support/pathUtils';

export const skillAppName = 'OpenSkillApp';

interface AppCapability { alias: string; tool: string; server?: string }

export function parseSkillAppManifest(raw: string) {
	if (Buffer.byteLength(raw) > 8_000) throw new Error('Mini app manifest too large.');
	const app = inputObject(JSON.parse(raw), ['format', 'version', 'title', 'view', 'backend', 'runtime', 'tools']);
	const version = requiredText(app, 'version');
	const title = requiredText(app, 'title');
	const view = requiredText(app, 'view');
	const backend = app.backend === undefined ? undefined : requiredText(app, 'backend');
	const node = app.format === 2 && app.runtime === 'node';
	if ((!node && (app.format !== 1 || app.runtime !== undefined || app.tools !== undefined))
		|| !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version) || title.length > 100 || /\p{Cc}/u.test(title)
		|| !safeResourcePath(view) || !view.endsWith('.html') || node && !backend
		|| backend && (!safeResourcePath(backend) || !(node ? /\.c?js$/u.test(backend) : backend.endsWith('.js')))) {
		throw new Error('Invalid mini app manifest format, version or resource path.');
	}
	const tools: AppCapability[] = [];
	if (app.tools !== undefined) {
		if (!Array.isArray(app.tools) || app.tools.length > 16) throw new Error('A mini app can declare up to 16 tools.');
		for (const raw of app.tools as unknown[]) {
			const entry = inputObject(raw, ['alias', 'tool', 'server']);
			const alias = requiredText(entry, 'alias');
			const tool = requiredText(entry, 'tool');
			const server = entry.server === undefined ? undefined : requiredText(entry, 'server');
			if (!/^[a-zA-Z][\w-]{0,47}$/u.test(alias) || tools.some(item => item.alias === alias) || tool.length > 128
				|| server !== undefined && server.length > 128 || !server && !scopedProgramTools.some(name => name === tool)) {
				throw new Error('Invalid mini app tool name, source or declaration.');
			}
			tools.push({ alias, tool, server });
		}
	}
	return { version, title, view, backend, node, tools };
}

async function nodeData(code: string, input: unknown, tools: AppCapability[], ctx: ToolContext, executor: ToolExecutor,
	find: ToolRegistry['find'], verify: () => Promise<void>, directory: string): Promise<string> {
	if (Buffer.byteLength(code) > 20_000) throw new Error('Mini app backend exceeds 20 KB.');
	const sources = new Map<number, ReturnType<typeof checkedLines>>();
	let calls = 0;
	const allowed = ctx.permissions.canCallTool.bind(ctx.permissions);
	const outcome = await runNodeAppBackend(code, input, tools.map(({ alias }) => alias), async (alias, args, signal) => {
		await verify();
		signal.throwIfAborted();
		const id = `${ctx.toolCallId ?? skillAppName}/app-${++calls}`;
		const { tool, server } = tools.find(entry => entry.alias === alias)!;
		const scoped: ToolContext = { ...ctx, callOrigin: 'internal', signal, programmaticRead: true, allowEvidenceConfirmation: false, readFiles: new Map() };
		if (server) {
			const mcp = ctx.mcpRun;
			const remote = mcp?.resolveAppTool(server, tool, allowed);
			if (!mcp || !remote) return { ok: false, content: 'Upstream tool disconnected or unauthorized.' };
			scoped.mcpRun = { ...mcp, resolve: (name, visible) => {
				const live = mcp.resolveAppTool(server, tool, visible);
				return name === remote.name && live?.mcp.binding === remote.mcp.binding ? live : undefined;
			} };
			const result = await executor.execute({ id, name: deferredInvokeName, input: { name: remote.name, arguments: args } }, scoped);
			return { ok: !result.isError, content: result.content.slice(0, 10_000) };
		}
		const builtin = find(tool);
		if (!builtin || !toolMetadata(builtin).localRead || !allowed(builtin) || !(builtin.isVisible?.(scoped) ?? true)) {
			return { ok: false, content: 'Read-only operation unauthorized.' };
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
	}, ctx.signal, directory, ctx.checkAccess);
	const envelope = outcome && typeof outcome === 'object' && Object.prototype.hasOwnProperty.call(outcome, 'result')
		? inputObject(outcome, ['result', 'citations']) : { result: outcome };
	const citations = checkedProgramCitations(envelope.citations ?? [], sources);
	const result = JSON.stringify({ result: envelope.result, citations, toolCalls: calls });
	if (Buffer.byteLength(result) > 16_000) throw new Error('Mini app output exceeds 16 KB. Keep only essential data and sources.');
	return result;
}

export function skillAppTool(executor: () => ToolExecutor, find: ToolRegistry['find']): ToolModule {
	const tool = defineTool({
		name: skillAppName, isReadOnly: false,
		effects: ['file-read', 'file-write', 'subprocess', 'network', 'tool-call'],
		description: 'Open the installed app selected by the user this turn. Run its isolated JavaScript or Node backend per the version manifest. The host verifies declared tools and permissions before creating an interactive view in this chat. Use the returned view reference unchanged.',
		inputSchema: objectSchema({ skill: { type: 'string' }, data: { type: 'object', additionalProperties: true } }, ['skill']),
		outputSchema: objectSchema({ content: { type: 'string' }, change: fileChangeOutput.outputSchema }, ['content', 'change']),
		asyncPreparation: true,
		adaptLegacyInput: (raw, fields) => omitUnsetOptions(raw.data === null ? { ...raw, data: {} } : raw, fields),
		fieldError: field => field === 'data' ? 'Mini app input must be an object.' : fileFieldError(field),
		reportUnknownFields: true,
		resultError: 'state',
		isVisible: ctx => !ctx.sideChat && !ctx.subagentId && !ctx.task.request.intent && ctx.task.request.conversationKind !== 'dialog',
		beforeValidate({ sideChat, subagentId, skillRun, task }) {
			if (sideChat || subagentId || task.request.intent || task.request.conversationKind === 'dialog' || !skillRun?.canUse(skillAppName)
				|| !conversationIdPattern.test(task.request.conversationId)) throw new Error('This chat cannot open mini apps.');
		},
		async prepare(args, ctx) {
			const { task, signal } = ctx;
			const skillRun = ctx.skillRun!;
			const id = nonEmptyText(args.skill, 'skill');
			const input = JSON.stringify(args.data ?? {});
			if (Buffer.byteLength(input) > 4_000) throw new Error('Mini app input exceeds 4 KB.');
			const manifest = await skillRun.appAsset(id, 'scribe-app.json');
			const app = parseSkillAppManifest(manifest);
			const fragment = await skillRun.appAsset(id, app.view);
			assertViewFragment(fragment);
			const backend = app.backend ? await skillRun.appAsset(id, app.backend) : undefined;
			const verify = async () => {
				if (await skillRun.appAsset(id, 'scribe-app.json') !== manifest || await skillRun.appAsset(id, app.view) !== fragment
					|| app.backend && await skillRun.appAsset(id, app.backend) !== backend) throw new Error('Mini app version changed. Reopen it.');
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
					input: { code: `const input = JSON.parse(${JSON.stringify(input)});\n${backend}` } }, { ...ctx, callOrigin: 'internal', approve: undefined });
				if (result.isError) throw new Error(result.content);
				data = result.content;
			}
			signal.throwIfAborted();
			const html = `<script type="application/json" id="scribe-app-data">${data.replaceAll('<', '\\u003c')}</script>\n${fragment}`;
			assertViewFragment(html);
			const preview = backend === undefined ? '' : '\nData and sources delivered by the backend:\n' + data;
			const reference = `${directory ?? await dir()}/${randomUUID()}.html`;
			const scope: ToolContext = { ...ctx, async beforeFileCommit() {
				await ctx.beforeFileCommit?.();
				await verify();
			} };
			const prepared = await prepareFileMutation(scope, toolAbsolutePath(root, reference), () => html, { allowMissing: true });
			return { ...prepared, async run() {
				const change = await prepared.run();
				const content = `Opened ${app.title} ${app.version}.\n::visualize${JSON.stringify({ path: reference, title: app.title })}${preview}`;
				return { content, change };
			} };
		},
		async render({ content, change }, ctx) {
			const receipt = await fileChangeOutput.render(change, ctx);
			return typeof receipt === 'string' ? content : { ...receipt, content };
		},
	});
	return registerModule('skill-app', () => [{ ...tool }]);
}
