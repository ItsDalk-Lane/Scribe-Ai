import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Message, RunContext, SavedRun } from '../../types';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createContextBuilder, taskMessage } from '../context/contextBuilder';
import { conversationHistory } from '../context/conversationHistory';
import { createRunPromptContext, type PromptCheckpoint } from '../context/promptContext';
import { promptText } from '../context/promptXml';
import { createProjectRules } from '../context/projectRules';
import { chatSystemPrompt } from '../context/systemPrompt';
import { inputBytes } from '../context/contextBuilder';

function context(history: Message[] = [], workspace?: RunContext['task']['request']['workspace'], cwd = ''): RunContext {
	const request = { conversationId: 'context-test', instruction: '按规则整理资料。', refs: [], ...(workspace && { workspace }) };
	return {
		cwd, model: { providerId: 'context-test', model: 'test' },
		task: { id: 'test', status: 'running', createdAt: 0, updatedAt: 0, request },
		observer: {},
		permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal,
		readFiles: new Map(), readDelivery: createReadDelivery(), history,
	} as unknown as RunContext;
}
const dialogBudget = (bytes: number) => inputBytes({ ...context().model, system: chatSystemPrompt, messages: [], tools: [] }) + bytes;
const builder = createContextBuilder({ all: () => [], find: () => undefined });
const textOf = (messages: Message[]) => messages.map(promptText).join('\n');

void test('独立目录工作区继承开场快照与规则：跨日只追加，来源固定不再转入历史补写，切换目录标明旧路径归属', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 22, 10) });
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-directory-workspace-')));
	const other = await realpath(await mkdtemp(join(tmpdir(), 'scribe-directory-other-')));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	t.after(() => rm(other, { recursive: true, force: true }));
	await writeFile(join(cwd, 'AGENTS.md'), '目录规则：先核对再写入。');
	const workspace = { mode: 'directory' as const, path: cwd };
	const checkpoints: PromptCheckpoint[] = [];
	const firstCtx = context([], workspace, cwd);
	firstCtx.projectRules = createProjectRules(cwd, firstCtx.signal, () => true);
	firstCtx.promptContext = createRunPromptContext([], undefined, async (item) => { checkpoints.push(item); });
	const firstUser = taskMessage(firstCtx.task.request);
	const first = await builder.build(firstCtx, [firstUser], dialogBudget(10_000));
	await first.beforeSend?.('https://model.test/chat');
	await first.onDispatch?.('https://model.test/chat', 0);
	const firstOpening = promptText(first.messages[0]!);
	assert.ok(firstOpening.includes(`Workspace ${JSON.stringify(cwd)}. Relative paths resolve against this directory.`));
	assert.match(firstOpening, /目录规则：先核对再写入/u);
	assert.match(firstOpening, /Date and timezone 2026-12-22/u);

	const run1: SavedRun = {
		request: firstCtx.task.request, model: firstCtx.model, promptCheckpoints: checkpoints,
		state: { taskId: 'task-1', turn: 1, status: 'done', pendingCalls: [], messages: [firstUser, { role: 'assistant', content: '第一轮完成。' }] },
	};
	// 跨日重开：同一目录的开场快照与规则逐字节保留，只在尾部追加日期。
	t.mock.timers.setTime(new Date(2026, 11, 23, 10).getTime());
	const checkpoints2: PromptCheckpoint[] = [];
	const secondCtx = {
		...context([], workspace, cwd),
		...conversationHistory({ id: 'context-test', runs: [run1] }, false, workspace, cwd),
	};
	secondCtx.task.request.instruction = '第二天继续。';
	secondCtx.projectRules = createProjectRules(cwd, secondCtx.signal, () => true);
	secondCtx.promptContext = createRunPromptContext([run1], undefined, async (item) => { checkpoints2.push(item); });
	const secondUser = taskMessage(secondCtx.task.request);
	const second = await builder.build(secondCtx, [secondUser], dialogBudget(10_000));
	await second.beforeSend?.('https://model.test/chat');
	await second.onDispatch?.('https://model.test/chat', 0);
	assert.equal(promptText(second.messages[0]!), firstOpening, '跨日开场快照与规则原样保留');
	const historyUser = second.messages.find((message) => message.role === 'user' && message.content.startsWith('按规则整理资料。'))!;
	assert.ok(historyUser, '上一轮问题仍在历史里');
	assert.doesNotMatch(promptText(historyUser), /originated in workspace/u, '同目录历史不再补写来源说明');
	assert.match(promptText(second.messages.at(-1)!), /Current date 2026-12-23/u, '跨日只在尾部追加日期');
	assert.equal(second.messages.slice(0, 1).length, 1);

	// 规则改版：旧版保留在开场，只追加新版，不重算第一段。
	await writeFile(join(cwd, 'AGENTS.md'), '目录规则：先核对再写入。\n新增规则：交付前列出验证结果。');
	const run2: SavedRun = {
		request: secondCtx.task.request, model: secondCtx.model, promptCheckpoints: checkpoints2,
		state: { taskId: 'task-2', turn: 1, status: 'done', pendingCalls: [], messages: [secondUser, { role: 'assistant', content: '第二轮完成。' }] },
	};
	const thirdCtx = {
		...context([], workspace, cwd),
		...conversationHistory({ id: 'context-test', runs: [run1, run2] }, false, workspace, cwd),
	};
	thirdCtx.task.request.instruction = '第三天继续。';
	thirdCtx.projectRules = createProjectRules(cwd, thirdCtx.signal, () => true);
	thirdCtx.promptContext = createRunPromptContext([run1, run2], undefined, () => Promise.resolve());
	const third = await builder.build(thirdCtx, [taskMessage(thirdCtx.task.request)], dialogBudget(10_000));
	assert.equal(promptText(third.messages[0]!), firstOpening, '规则改版不改写开场旧版规则');
	const thirdText = textOf(third.messages);
	assert.match(thirdText, /新增规则：交付前列出验证结果/u, '新版规则只追加在后面');

	// 切换目录后，旧目录归属仍明确标注；同目录不标注。
	const switched = conversationHistory({ id: 'context-test', runs: [run1, run2] }, false, { mode: 'directory', path: other }, join(cwd, 'vault'));
	assert.ok(textOf(switched.history ?? []).includes(`This turn originated in workspace ${JSON.stringify(cwd)}. Relative paths in this turn resolve against it.`));
	assert.match(textOf(switched.history ?? []), /Workspace changed\./u);
	const same = conversationHistory({ id: 'context-test', runs: [run1, run2] }, false, workspace, cwd);
	assert.doesNotMatch(textOf(same.history ?? []), /originated in workspace|Workspace changed\./u);
	assert.ok((same.history?.length ?? 0) >= 4, '两轮历史与检查点照常保留');
});

void test('子 Agent 目录开头快照化、新增条目追加增量，撤销与改版按条目过滤且不扩大权限', async () => {
	const policy = 'Delegation policy: delegate only when explicitly requested by the user.';
	const worker = '{"name":"worker","description":"写稿"}';
	const explorer = '{"name":"explorer","description":"查证"}';
	const reviewer = '{"name":"reviewer","description":"复核"}';
	const saved: PromptCheckpoint[] = [];
	const ctx = context();
	ctx.subagentCatalog = [policy, worker, explorer].join('\n');
	ctx.promptContext = createRunPromptContext([], undefined, async (item) => { saved.push(item); });
	const first = await builder.build(ctx, [taskMessage(ctx.task.request)], dialogBudget(10_000));
	await first.beforeSend?.('https://model.test/chat');
	await first.onDispatch?.('https://model.test/chat', 0);
	assert.match(textOf(first.messages.slice(0, 1)), /Delegation policy[\s\S]*"name":"worker"[\s\S]*"name":"explorer"/u, '第一次交付完整快照');
	const run1: SavedRun = { request: ctx.task.request, model: ctx.model, promptCheckpoints: [...saved],
		state: { taskId: 'task-1', turn: 1, status: 'done', pendingCalls: [], messages: [taskMessage(ctx.task.request), { role: 'assistant', content: '完成。' }] } };

	// 改版 worker、新增 reviewer：旧 worker 从原位置过滤掉，explorer 原样保留，新条目只在后面追加。
	const workerNew = '{"name":"worker","description":"写稿并核对引用"}';
	const saved2: PromptCheckpoint[] = [];
	const next = {
		...context(), ...conversationHistory({ id: 'context-test', runs: [run1] }),
		subagentCatalog: [policy, workerNew, explorer, reviewer].join('\n'),
	};
	next.task.request.instruction = '继续整理。';
	next.promptContext = createRunPromptContext([run1], undefined, async (item) => { saved2.push(item); });
	const second = await builder.build(next, [taskMessage(next.task.request)], dialogBudget(10_000));
	await second.beforeSend?.('https://model.test/chat');
	await second.onDispatch?.('https://model.test/chat', 0);
	const opening = textOf(second.messages.slice(0, 1));
	assert.doesNotMatch(opening, /"description":"写稿"/u, '改版旧条目从开场撤下');
	assert.match(opening, /"name":"explorer"/u, '其余旧条目保留');
	const all = textOf(second.messages);
	assert.equal(all.split('"name":"explorer"').length - 1, 1, '旧条目只出现一次');
	assert.equal(all.split('"description":"写稿并核对引用"').length - 1, 1, '新版条目只追加一次');
	assert.equal(all.split('"name":"reviewer"').length - 1, 1, '新增条目只追加一次');
	assert.ok(all.indexOf('"name":"reviewer"') > all.indexOf('继续整理。'), '增量跟在本轮提问之后');
	const run2: SavedRun = { request: next.task.request, model: next.model, promptCheckpoints: [...saved2],
		state: { taskId: 'task-2', turn: 1, status: 'done', pendingCalls: [], messages: [taskMessage(next.task.request), { role: 'assistant', content: '完成。' }] } };

	// 撤销 explorer：只撤下该条目，其余旧条目与已追加条目不动。
	const thirdCtx = {
		...context(), ...conversationHistory({ id: 'context-test', runs: [run1, run2] }),
		subagentCatalog: [policy, workerNew, reviewer].join('\n'),
	};
	thirdCtx.task.request.instruction = '再继续。';
	thirdCtx.promptContext = createRunPromptContext([run1, run2], undefined, () => Promise.resolve());
	const third = await builder.build(thirdCtx, [taskMessage(thirdCtx.task.request)], dialogBudget(10_000));
	const thirdText = textOf(third.messages);
	assert.doesNotMatch(thirdText, /"name":"explorer"/u, '撤销条目不再回放');
	assert.match(thirdText, /"description":"写稿并核对引用"/u, '其余仍有效条目保留');
	assert.match(thirdText, /"name":"reviewer"/u);
	assert.equal(thirdText.split('"description":"写稿并核对引用"').length - 1, 1);

	// 权限变化（不再具备生成子助手目录条件）：全部目录撤下，只留撤销说明。
	const revokedCtx = {
		...context(), ...conversationHistory({ id: 'context-test', runs: [run1, run2, { ...run2, request: thirdCtx.task.request, state: { ...run2.state, taskId: 'task-3' } }] }),
		subagentCatalog: undefined,
	};
	revokedCtx.task.request.instruction = '继续。';
	revokedCtx.promptContext = createRunPromptContext([run1, run2, { ...run2, request: thirdCtx.task.request, state: { ...run2.state, taskId: 'task-3' } }], undefined, () => Promise.resolve());
	const revoked = await builder.build(revokedCtx, [taskMessage(revokedCtx.task.request)], dialogBudget(10_000));
	const revokedText = textOf(revoked.messages);
	assert.doesNotMatch(revokedText, /"name":"worker"|"name":"reviewer"/u, '撤销后旧目录条目不回放');
	assert.match(revokedText, /Previously delivered subagent catalog has been revoked/u);
});

void test('独立目录工作区：根规则固定在开场，子目录规则按来源/范围/指纹绑定首次关联任务并在原位置去重恢复', async t => {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-subdir-rules-')));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const sub = join(cwd, 'docs');
	await (await import('node:fs/promises')).mkdir(sub, { recursive: true });
	const subRule = join(sub, 'AGENTS.md');
	const note = join(sub, 'note.md');
	await writeFile(subRule, '子目录规则：只读核对。');
	await writeFile(note, '笔记正文');
	const rootRule = join(cwd, 'AGENTS.md');
	await writeFile(rootRule, '根规则：先核对再写入。');
	const workspace = { mode: 'directory' as const, path: cwd };
	const runs: SavedRun[] = [];
	const buildRound = async (n: number, attach: boolean, canRead: (path: string) => boolean = () => true) => {
		const request = { conversationId: 'context-test', instruction: `第 ${n} 轮提问。`, refs: attach ? [{ path: note }] : [], workspace };
		const checkpoints: PromptCheckpoint[] = [];
		const base = conversationHistory({ id: 'context-test', runs }, false, workspace, cwd);
		const ctx = {
			...context([], workspace, cwd),
			...base,
			task: { id: `task-${n}`, status: 'running' as const, createdAt: 0, updatedAt: 0, request },
			permissions: { canRead, canWrite: () => true, canCallTool: () => false, canSendOutbound: () => true },
			projectRules: createProjectRules(cwd, new AbortController().signal, (path) => canRead(path)),
			promptContext: createRunPromptContext(runs, undefined, async (item) => { checkpoints.push(item); }),
		};
		const user = taskMessage(request);
		const built = await builder.build(ctx, [user], dialogBudget(20_000));
		await built.beforeSend?.('https://model.test/chat');
		await built.onDispatch?.('https://model.test/chat', 0);
		runs.push({ request, model: ctx.model, promptCheckpoints: checkpoints,
			state: { taskId: `task-${n}`, turn: 1, status: 'done', pendingCalls: [], messages: [user, { role: 'assistant', content: '完成。' }] } });
		return built;
	};
	const ruleSections = (request: Awaited<ReturnType<typeof buildRound>>) => request.messages.flatMap((message, index) =>
		(message.promptSections ?? []).filter((section) => section.tag === 'project-rules').map((section) => ({ index, text: section.text })));
	const rootInOpening = (request: Awaited<ReturnType<typeof buildRound>>) =>
		(request.messages[0]?.promptSections ?? []).some((section) => section.tag === 'project-rules' && section.text.includes('根规则：先核对再写入。'));
	const stablePrefix = (request: Awaited<ReturnType<typeof buildRound>>) =>
		request.messages.filter((message) => !message.transient).map(promptText);
	await (await import('node:fs/promises')).rm(rootRule);

	// 无根规则：四轮交替附上/不附子目录文件；子目录规则只在首次关联任务交付一次，后续不再抖动或重复。
	const first = await buildRound(1, true);
	assert.equal(rootInOpening(first), false, '没有根规则时开场不放子目录规则');
	assert.ok(!promptText(first.messages[0]!).includes('子目录规则：只读核对'), '子目录规则不进入开场');
	const firstRules = ruleSections(first);
	assert.equal(firstRules.length, 1);
	assert.match(firstRules[0]!.text, /子目录规则：只读核对/u);
	const questionIndex = first.messages.findIndex((message) => message.content.includes('第 1 轮提问'));
	assert.ok(firstRules[0]!.index > questionIndex, '子目录规则绑定到首次关联的任务消息之后');
	const baselinePrefix = stablePrefix(first);
	const second = await buildRound(2, false);
	assert.equal(ruleSections(second).filter((item) => item.text.includes('子目录规则：只读核对')).length, 1, '未引用不等于撤销，旧子目录规则仍在原位置');
	assert.ok(stablePrefix(second).slice(0, baselinePrefix.length - 1).every((text, index) => text === baselinePrefix[index]));
	const third = await buildRound(3, true);
	assert.equal(ruleSections(third).filter((item) => item.text.includes('子目录规则：只读核对')).length, 1, '再次引用同一版本不重复交付');
	const fourth = await buildRound(4, false);
	assert.equal(ruleSections(fourth).filter((item) => item.text.includes('子目录规则：只读核对')).length, 1, '交替引用不重新出现或消失');

	// 有根规则：根规则固定在开场且开场跨轮逐字节不变；子目录规则仍只出现一次。
	await writeFile(rootRule, '根规则：先核对再写入。');
	const withRootRuns: SavedRun[] = [];
	const runsBefore = runs.length;
	const buildWithRoot = async (n: number, attach: boolean, canRead: (path: string) => boolean = () => true) => {
		const request = { conversationId: 'context-test', instruction: `有根第 ${n} 轮。`, refs: attach ? [{ path: note }] : [], workspace };
		const checkpoints: PromptCheckpoint[] = [];
		const base = conversationHistory({ id: 'context-test', runs: withRootRuns }, false, workspace, cwd);
		const ctx = {
			...context([], workspace, cwd),
			...base,
			task: { id: `root-${n}`, status: 'running' as const, createdAt: 0, updatedAt: 0, request },
			permissions: { canRead, canWrite: () => true, canCallTool: () => false, canSendOutbound: () => true },
			projectRules: createProjectRules(cwd, new AbortController().signal, (path) => canRead(path)),
			promptContext: createRunPromptContext(withRootRuns, undefined, async (item) => { checkpoints.push(item); }),
		};
		const user = taskMessage(request);
		const built = await builder.build(ctx, [user], dialogBudget(20_000));
		await built.beforeSend?.('https://model.test/chat');
		await built.onDispatch?.('https://model.test/chat', 0);
		withRootRuns.push({ request, model: ctx.model, promptCheckpoints: checkpoints,
			state: { taskId: `root-${n}`, turn: 1, status: 'done', pendingCalls: [], messages: [user, { role: 'assistant', content: '完成。' }] } });
		return built;
	};
	const r1 = await buildWithRoot(1, true);
	assert.equal(rootInOpening(r1), true, '根规则固定在开场');
	const opening = promptText(r1.messages[0]!);
	const r2 = await buildWithRoot(2, false);
	assert.equal(promptText(r2.messages[0]!), opening, '子目录未引用不改写开场');
	assert.equal(ruleSections(r2).filter((item) => item.text.includes('子目录规则：只读核对')).length, 1);
	const r3 = await buildWithRoot(3, true);
	assert.equal(promptText(r3.messages[0]!), opening);
	assert.equal(ruleSections(r3).filter((item) => item.text.includes('子目录规则：只读核对')).length, 1);
	const r4 = await buildWithRoot(4, false);
	assert.equal(promptText(r4.messages[0]!), opening);
	assert.equal(ruleSections(r4).filter((item) => item.text.includes('子目录规则：只读核对')).length, 1);

	// 修改：旧版本从原位置撤下，新版本只在重新关联的任务交付一次，根规则开场不变。
	await writeFile(subRule, '子目录规则：先复核再写入（新版）。');
	const r5 = await buildWithRoot(5, true);
	const r5Text = textOf(r5.messages);
	assert.doesNotMatch(r5Text, /子目录规则：只读核对/u, '改版后旧子目录规则撤下');
	assert.equal(r5Text.split('子目录规则：先复核再写入（新版）').length - 1, 1, '新版只出现一次');
	assert.equal(promptText(r5.messages[0]!), opening, '根规则固定在开场不随子目录改版');
	const r6 = await buildWithRoot(6, false);
	assert.doesNotMatch(textOf(r6.messages), /子目录规则：只读核对/u);
	assert.equal(textOf(r6.messages).split('子目录规则：先复核再写入（新版）').length - 1, 1, '后续未引用仍保留有效版本');

	// 权限变化：子目录不可读时只撤下该规则，根规则开场不受影响。
	const r7 = await buildWithRoot(7, true, (path) => path !== subRule);
	const r7Text = textOf(r7.messages);
	assert.doesNotMatch(r7Text, /子目录规则：先复核再写入（新版）/u, '权限撤回后旧子目录规则撤下');
	assert.equal(promptText(r7.messages[0]!), opening, '根规则开场仍保持不变');
	assert.equal(rootInOpening(r7), true);

	// 删除：子目录规则文件删除后撤下对应项，不残留旧版本。
	await (await import('node:fs/promises')).rm(subRule);
	const r8 = await buildWithRoot(8, true);
	assert.doesNotMatch(textOf(r8.messages), /子目录规则：/u);
	assert.equal(promptText(r8.messages[0]!), opening);
	void runsBefore;
});

void test('旧会话混合目录规则迁移：只保留根规则，陈旧子目录规则不再回放', async t => {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-legacy-rules-')));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, 'AGENTS.md'), '根规则：保持。');
	const workspace = { mode: 'directory' as const, path: cwd };
	const rootBlock = `Applicable directory ${cwd}\nRule file ${join(cwd, 'AGENTS.md')}\n根规则：保持。`;
	const subBlock = `Applicable directory ${join(cwd, 'old')}\nRule file ${join(cwd, 'old', 'AGENTS.md')}\n旧子目录规则：已删除。`;
	const legacy = { after: 0, key: 'rules', section: { tag: 'project-rules' as const, text: `${rootBlock}\n\n${subBlock}`,
		source: { kind: 'runtime' as const, path: cwd, fingerprint: 'a'.repeat(64) } } };
	const oldUser = taskMessage({ conversationId: 'legacy', instruction: '旧问题', refs: [], workspace });
	const run: SavedRun = { request: { conversationId: 'legacy', instruction: '旧问题', refs: [], workspace }, model: { providerId: 'context-test', model: 'test' },
		promptCheckpoints: [legacy], state: { taskId: 'old-task', turn: 1, status: 'done', pendingCalls: [], messages: [oldUser, { role: 'assistant', content: '旧回答' }] } };
	const request = { conversationId: 'legacy', instruction: '新问题', refs: [], workspace };
	const ctx = {
		...context([], workspace, cwd), ...conversationHistory({ id: 'legacy', runs: [run] }, false, workspace, cwd),
		task: { id: 'new-task', status: 'running' as const, createdAt: 0, updatedAt: 0, request },
		projectRules: createProjectRules(cwd, new AbortController().signal, () => true),
		promptContext: createRunPromptContext([run], undefined, () => Promise.resolve()),
	};
	const built = await builder.build(ctx, [taskMessage(request)], dialogBudget(20_000));
	const text = textOf(built.messages);
	assert.match(text, /根规则：保持。/u);
	assert.doesNotMatch(text, /旧子目录规则：已删除。/u, '旧混合块里的陈旧子目录规则不回放');
	assert.equal(text.split('根规则：保持。').length - 1, 1, '根规则不重复交付');
});

void test('子目录规则临时读取警告与工作区切换提示只随本轮尾部出现，不改写开场快照', async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-rules-tail-')));
	const other = await realpath(await mkdtemp(join(tmpdir(), 'scribe-rules-other-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	t.after(() => rm(other, { recursive: true, force: true }));
	await writeFile(join(root, 'AGENTS.md'), '根规则：保持固定。');
	await mkdir(join(root, 'sub'), { recursive: true });
	await writeFile(join(root, 'sub', 'AGENTS.md'), '子'.repeat(33_000));
	await writeFile(join(root, 'sub', 'a.md'), 'example');
	const workspace = { mode: 'directory' as const, path: root };
	const buildTurn = async (runs: SavedRun[], instruction: string, refs: RunContext['task']['request']['refs']) => {
		const checkpoints: PromptCheckpoint[] = [];
		const base = context([], workspace, root);
		const ctx = {
			...base, ...conversationHistory({ id: 'rules-tail', runs }, false, workspace, root),
			task: { id: `task-${runs.length + 1}`, status: 'running' as const, createdAt: 0, updatedAt: 0,
				request: { conversationId: 'rules-tail', instruction, refs, workspace } },
		} as unknown as RunContext;
		ctx.projectRules = createProjectRules(root, ctx.signal, () => true);
		ctx.promptContext = createRunPromptContext(runs, undefined, async (item) => { checkpoints.push(item); });
		const user = taskMessage(ctx.task.request);
		const built = await builder.build(ctx, [user], dialogBudget(10_000));
		await built.beforeSend?.('https://model.test/chat');
		await built.onDispatch?.('https://model.test/chat', 0);
		const run: SavedRun = { request: ctx.task.request, model: ctx.model, promptCheckpoints: checkpoints,
			state: { taskId: ctx.task.id, turn: 1, status: 'done', pendingCalls: [], messages: [user, { role: 'assistant', content: '完成。' }] } };
		return { built, run };
	};
	const turn1 = await buildTurn([], '第一轮。', []);
	const opening = promptText(turn1.built.messages[0]!);
	assert.match(opening, /根规则：保持固定。|Workspace/u);
	assert.doesNotMatch(textOf(turn1.built.messages), /not read completely/u);
	const runs = [turn1.run];
	// 附上超大子目录文件：警告只在本次请求尾部（执行前可见），开场字节不变。
	const turn2 = await buildTurn(runs, '第二轮。', [{ path: join(root, 'sub', 'a.md'), kind: 'file' }]);
	assert.equal(promptText(turn2.built.messages[0]!), opening, '开场快照不被临时读取警告改写');
	assert.match(promptText(turn2.built.messages.at(-1)!), /not read completely/u, '警告随本轮尾部在模型执行前可见');
	runs.push(turn2.run);
	// 不附该目录文件：临时警告撤下，开场仍不变，旧警告不进入历史检查点。
	const turn3 = await buildTurn(runs, '第三轮。', []);
	assert.equal(promptText(turn3.built.messages[0]!), opening);
	assert.doesNotMatch(textOf(turn3.built.messages), /not read completely/u);
	runs.push(turn3.run);
	// 再次附上：行为一致，不重复写入规则或警告。
	const turn4 = await buildTurn(runs, '第四轮。', [{ path: join(root, 'sub', 'a.md'), kind: 'file' }]);
	assert.equal(promptText(turn4.built.messages[0]!), opening);
	assert.equal(textOf(turn4.built.messages).split('not read completely').length - 1, 1);

	// 工作区切换提示：同样只在尾部，不进开场。
	const switchCtx = {
		...context([], workspace, root), previousWorkspace: { mode: 'directory' as const, path: other },
		...conversationHistory({ id: 'rules-tail', runs }, false, workspace, root),
		task: { id: 'switch-turn', status: 'running' as const, createdAt: 0, updatedAt: 0,
			request: { conversationId: 'rules-tail', instruction: '切换后的任务。', refs: [], workspace } },
	} as unknown as RunContext;
	switchCtx.projectRules = createProjectRules(root, switchCtx.signal, () => true);
	switchCtx.promptContext = createRunPromptContext(runs, undefined, () => Promise.resolve());
	const switched = await builder.build(switchCtx, [taskMessage(switchCtx.task.request)], dialogBudget(10_000));
	assert.equal(promptText(switched.messages[0]!), opening, '工作区切换提示不改写开场');
	assert.match(promptText(switched.messages.at(-1)!), /Workspace changed from/u, '切换提示在本轮任务附近可见');
});
