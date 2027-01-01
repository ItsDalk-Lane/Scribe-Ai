// 固定工具意图，独立核对产品真实的审批、已读登记、批注绑定和落盘。模型自行选择另计。
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { App } from 'obsidian';
import type { Message, SavedRun, TaskRequest, ToolContext } from '../../../../src/types';
import { contextOf } from '../../../../src/orchestration/annotations/locate';
import { createAnnotations } from '../../../../src/orchestration/annotations/service';
import { parseNumberedGoalReport } from '../../../../src/orchestration/chatGoal';
import { createContextBuilder, inputBytes, taskMessage } from '../../../../src/orchestration/context/contextBuilder';
import { createRunPromptContext, type PromptCheckpoint } from '../../../../src/orchestration/context/promptContext';
import { promptText } from '../../../../src/orchestration/context/promptXml';
import { createRunContext } from '../../../../src/orchestration/runContext';
import { normalizeSettings } from '../../../../src/orchestration/settings/defaults';
import { createToolLayer } from '../../../../src/tools';
import { fileFingerprint } from '../../../../src/tools/support/fileAccess';

const [, , variant, record] = process.argv;
const candidate = variant === 'candidate';
const root = dirname(record!);
const address = 'https://model.invalid/v1/completions';
const model = { providerId: 'offline', model: 'fixture' };
const path = '场记.md';
const quote = '暂定周二布景。';
const replacement = '周三布景。';

async function setup(id: string, params: Partial<TaskRequest>) {
	const cwd = join(await realpath(root), id);
	await mkdir(cwd);
	const app = {
		workspace: { getActiveFile: () => null }, internalPlugins: { getEnabledPluginById: () => false },
		vault: {
			configDir: '.fixture', getFileByPath: () => null, getFiles: () => [],
			adapter: {
				getBasePath: () => cwd,
				async process(target: string, change: (source: string) => string) {
					assert.equal(target, path);
					const file = join(cwd, target);
					await writeFile(file, change(await readFile(file, 'utf8')));
				},
			},
		},
	} as unknown as App;
	const layer = createToolLayer(undefined, undefined, undefined, undefined, app);
	const builder = createContextBuilder(layer.registry, app, () => false);
	const request: TaskRequest = { conversationId: 'fixture', instruction: '按批注改写布景安排。', refs: [{ path }],
		memoryV2Disabled: true, ...params };
	const ctx = await createRunContext({ id, status: 'running', createdAt: 0, updatedAt: 0, request },
		{ cwd, vaultRoot: cwd, model, observer: {}, signal: new AbortController().signal }, '.fixture', () => true, false, 'ask');
	const checkpoints: PromptCheckpoint[] = [];
	ctx.promptContext = createRunPromptContext([], undefined, async item => { checkpoints.push(item); });
	function build(bytes = 80_000, rest: Message[] = []) {
		return builder.build(ctx, [taskMessage(request), ...rest], bytes);
	}
	return { ctx, app, layer, build, checkpoints };
}

async function annotation(mode: 'approve' | 'refuse' | 'stale' | 'large' | 'changed' | 'selectionLarge' | 'noWrite') {
	const { ctx, app, layer, build, checkpoints } = await setup(mode, mode === 'selectionLarge' ? { refs: [{ path, lines: [1, 4] }] } : {});
	if (mode === 'noWrite') ctx.permissions.canWrite = () => false;
	const file = join(ctx.cwd, path);
	const source = ['## 下午场', quote, '保留附记。', mode === 'large' || mode === 'selectionLarge' ? '其它场景。'.repeat(900) : ''].join('\n');
	await writeFile(file, source);
	const service = createAnnotations(app, normalizeSettings(null), join(ctx.cwd, 'annotations.json'));
	try {
		assert.equal(await service.load(), true);
		const from = source.indexOf(quote), to = from + quote.length;
		const comment = service.create({ path, kind: 'comment', from, to, quote, original: quote, plain: quote,
			body: '整句改为“周三布景。”', ...contextOf(source, from, to) });
		ctx.annotations = (...args) => service.block(...args);
		ctx.prepareAnnotationEdit = (...args) => service.prepareEdit(...args);
		const req = await build();
		const text = req.messages.map(promptText).join('\n');
		const key = /"annotation_key":"([^"]+)"/u.exec(text)?.[1];
		if (mode === 'selectionLarge' || mode === 'noWrite') {
			assert.match(text, /Note annotations/u);
			if (mode === 'selectionLarge') assert.equal(key, undefined);
			if (candidate) assert.doesNotMatch(text, /First verify each quote/u);
			assert.equal(await readFile(file, 'utf8'), source);
			return;
		}
		assert.ok(key && req.toolScope?.direct.has('Edit'));
		if (candidate) {
			assert.match(text, /First verify each quote[\s\S]*use Read if missing[\s\S]*refusal[\s\S]*never fall back/u);
			assert.equal(text.split('First verify each quote').length, 2);
		}
		await req.beforeSend?.(address);
		await req.onDispatch?.(address, 0, { requestId: mode, attempt: 0 });
		const accepted = () => ctx.readDelivery.hasFullRead(file, fileFingerprint(source));
		assert.equal(accepted(), false, '仅有派发记录不算已读');
		ctx.readDelivery.accept(req.messages);
		assert.equal(accepted(), mode !== 'large', '仅送达批注不能替代正文');
		assert.doesNotMatch(JSON.stringify(checkpoints), /First verify each quote/u);
		const phases: string[] = [];
		const toolCtx: ToolContext = {
			...ctx, app, toolScope: req.toolScope,
			recordApproval: async row => { phases.push(row.phase); },
			approve: async () => {
				if (mode === 'stale') service.save(comment, '不再修改。');
				if (mode === 'changed') await writeFile(file, source + '另有更改。');
				return mode !== 'refuse';
			},
		};
		const edit = (id: string) => layer.executor.execute({ name: 'Edit', id,
			input: { intent: '按批注替换原句', file_path: path, old_string: quote, new_string: replacement, annotation_key: key } }, toolCtx);
		if (mode === 'large') {
			const blocked = await edit('unread');
			assert.ok(blocked.isError && /Use Read/u.test(blocked.content), blocked.content);
			assert.deepEqual(phases, []);
			const read = await layer.executor.execute({ name: 'Read', id: 'read',
				input: { intent: '核对原文', file_path: path, offset: 1, limit: 3 } }, toolCtx);
			assert.ok(!read.isError && read.content.includes(quote), read.content);
		}
		const result = await edit('edit');
		const success = mode === 'approve' || mode === 'large';
		assert.deepEqual(phases, ['request', 'decision']);
		assert.equal(!result.isError, success, result.content);
		assert.equal(result.noteChange?.path === path, success, mode + " 笔记回执");
		assert.equal(Boolean(comment.applied), success, mode + " 批注状态");
		if (mode === 'refuse') assert.match(result.content, /did not approve/u);
		assert.equal(await readFile(file, 'utf8'), success ? source.replace(quote, replacement)
			: mode === 'changed' ? source + '另有更改。' : source);
	} finally {
		await service.dispose();
	}
}

async function format() {
	for (const kind of ['plan', 'goal'] as const) {
		const { ctx, build, checkpoints } = await setup(kind, { instruction: '核对场记日期。', refs: [],
			...(kind === 'goal' ? { goalRound: true, goalContext: 'Acceptance criteria\n1. 核对场记日期' } : { intent: 'plan' }) });
		const req = await build();
		assert.ok(inputBytes(req) <= 80_000);
		await req.beforeSend?.(address);
		await req.onDispatch?.(address, 0, { requestId: kind, attempt: 0 });
		assert.doesNotMatch(JSON.stringify(checkpoints), /<!-- scribe/u);
		const message = req.messages.find(item => item.transient && promptText(item).includes('<!-- scribe'));
		assert.equal(Boolean(message), candidate);
		if (message) {
			assert.match(promptText(message), /<!\[CDATA\[/u);
			assert.doesNotMatch(promptText(structuredClone(message)), /<!-- scribe|<!\[CDATA\[/u);
			if (kind === 'goal') {
				const json = /<!-- scribe-goal-report: (.+) -->/u.exec(promptText(message))?.[1];
				assert.ok(json);
				const sample = parseNumberedGoalReport(JSON.parse(json), 1);
				assert.deepEqual(sample?.checks, [], '模板不暗示已经通过任何一项验收');
				assert.ok(sample?.remaining.length);
			}
		}
		const toolName = kind === 'plan' ? 'SubmitPlan' : 'ReportGoal';
		const second = await build(80_000, [
			{ role: 'assistant', content: '', toolCalls: [{ id: 'submit', name: toolName, input: {} }] },
			{ role: 'tool', toolCallId: 'submit', toolName, isError: false, content: '已提交。' },
		]);
		assert.doesNotMatch(second.messages.map(promptText).join('\n'), /<!-- scribe/u);
		if (candidate) assert.doesNotMatch(second.messages.map(promptText).join('\n'), /plan text format|text receipt format/u);
		assert.equal(req.system, second.system);
		const reopened: SavedRun = { request: ctx.task.request, model, promptCheckpoints: [
			{ key: 'mode', after: 1, section: { tag: 'system-reminder', text: 'Use the text receipt format specified in the system prompt.' } },
		], state: { status: 'done', taskId: kind, turn: 1, pendingCalls: [], messages: [taskMessage(ctx.task.request)] } };
		ctx.promptContext = createRunPromptContext([], reopened, async () => {});
		const third = await build();
		if (candidate) assert.doesNotMatch(third.messages.map(promptText).join('\n'), /specified in the system prompt/u);
	}
}

async function main() {
	for (const mode of ['approve', 'refuse', 'stale', 'large', 'changed', 'selectionLarge', 'noWrite'] as const) await annotation(mode);
	await format();
	console.log(variant + ' 已核对已读证据、批准和拒绝、审批中批注或正文变化、大文件、重开与两种备用格式');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
