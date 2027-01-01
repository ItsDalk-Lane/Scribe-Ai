import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { App } from 'obsidian';
import type { Message, ModelRequest, RunContext, SavedRun } from '../../types';
import { createContextBuilder, taskMessage } from '../context/contextBuilder';
import { conversationHistory } from '../context/conversationHistory';
import { createRunPromptContext, isPromptCheckpoint, type PromptCheckpoint } from '../context/promptContext';
import { promptText } from '../context/promptXml';
import { createSkillRun, skillCatalogBatches } from '../context/skillRun';
import { createSkillRegistry } from '../context/skills';
import { normalizeSettings } from '../settings/defaults';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createToolRegistry } from '../../tools';
import { skillTools } from '../../tools/skillTools';
import { deferredTools } from '../../tools/deferredTools';

function baseContext(vault: string): RunContext {
	return {
		cwd: vault, vaultRoot: vault, model: { providerId: 'test', model: 'test' }, observer: {},
		permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => true, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
	} as unknown as RunContext;
}

async function writeSkill(vault: string, name: string, description: string) {
	const dir = join(vault, '.agents', 'skills', name);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n说明正文`);
}

async function harness(vault: string, app: App, settings: ReturnType<typeof normalizeSettings>) {
	const tools = createToolRegistry([skillTools, deferredTools(() => tools.all())]);
	const builder = createContextBuilder(tools, app);
	const runs: SavedRun[] = [];
	const build = async (n: number, instruction: string, options: { maxBytes?: number } = {}) => {
		const request = { conversationId: 'skill-catalog', instruction, refs: [] };
		const checkpoints: PromptCheckpoint[] = [];
		const base = conversationHistory({ id: 'skill-catalog', runs }, false, undefined, vault);
		const ctx = {
			...baseContext(vault), ...base,
			task: { id: `task-${n}`, status: 'running' as const, createdAt: 0, updatedAt: 0, request },
			skillRun: createSkillRun(createSkillRegistry(app, settings, () => Promise.resolve(), { draft: async () => false, install: async () => false }),
				request, 32_000, new AbortController().signal),
			promptContext: createRunPromptContext(runs, undefined, async (item) => { checkpoints.push(item); }),
		} as unknown as RunContext;
		const user = taskMessage(request);
		const built = await builder.build(ctx, [user], options.maxBytes ?? 200_000);
		await built.beforeSend?.('https://model.test/chat');
		await built.onDispatch?.('https://model.test/chat', 0);
		runs.push({ request, model: ctx.model, promptCheckpoints: checkpoints,
			state: { taskId: `task-${n}`, turn: 1, status: 'done', pendingCalls: [], messages: [user, { role: 'assistant', content: '完成。' }] } });
		return built;
	};
	return { build, runs, builder };
}

const catalogSections = (request: ModelRequest) => request.messages.flatMap((message, index) =>
	(message.promptSections ?? []).filter((section) => section.tag === 'available-skills').map((section) => ({ index, text: section.text })));
const catalogText = (request: ModelRequest) => catalogSections(request).map(({ text }) => text).join('\n');
const count = (request: ModelRequest, needle: string) => catalogText(request).split(needle).length - 1;
const stablePrefix = (request: ModelRequest) => request.messages.filter((message) => !message.transient).map(promptText);

void test('技能目录逐项冻结：新增只追加增量，撤销/改版过滤相关项，恢复不复活多份旧目录（重启与预算）', async t => {
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-catalog-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' }, workspace: { getActiveFile: () => undefined } } as unknown as App;
	const settings = normalizeSettings(null);
	await Promise.all([
		writeSkill(vault, 'alpha', '甲技能说明'),
		writeSkill(vault, 'beta', '乙技能说明'),
	]);
	const { build } = await harness(vault, app, settings);

	// 第 1 轮：首次交付完整目录快照。
	const round1 = await build(1, '第一轮整理。');
	assert.equal(count(round1, '甲技能说明'), 1);
	assert.equal(count(round1, '乙技能说明'), 1);
	assert.equal(catalogSections(round1).length, 1, '首轮只有一份目录快照');
	const opening = promptText(round1.messages[0]!);

	// 第 2 轮新增丙技能：旧快照字节保持，只追加新增行，不重发整份目录。
	await writeSkill(vault, 'gamma', '丙技能说明');
	const round2 = await build(2, '第二轮整理。');
	assert.equal(promptText(round2.messages[0]!), opening, '旧目录快照不改写开场');
	assert.equal(count(round2, '甲技能说明'), 1);
	assert.equal(count(round2, '乙技能说明'), 1);
	assert.equal(count(round2, '丙技能说明'), 1, '新增技能只追加一条增量行');
	const question = round2.messages.findIndex((message) => message.content.includes('第二轮整理'));
	const gammaSection = catalogSections(round2).find(({ text }) => text.includes('丙技能说明'))!;
	assert.ok(gammaSection.index > question, '新增行跟着本轮任务之后追加');

	// 第 3 轮删除甲技能：只过滤掉甲那一行，其余条目原位保留，不整块撤下。
	await rm(join(vault, '.agents', 'skills', 'alpha'), { recursive: true, force: true });
	const round3 = await build(3, '第三轮整理。');
	assert.equal(count(round3, '甲技能说明'), 0, '撤销的条目从旧目录中过滤掉');
	assert.equal(count(round3, '乙技能说明'), 1);
	assert.equal(count(round3, '丙技能说明'), 1);
	assert.equal(count(round3, 'Previously delivered skill catalog has been revoked'), 0, '只撤销单条不误报整块撤销');

	// 第 4 轮保持不变：目录不回退也不重复，前缀稳定。
	const round4 = await build(4, '第四轮整理。');
	assert.equal(count(round4, '甲技能说明'), 0);
	assert.equal(count(round4, '乙技能说明'), 1);
	assert.equal(count(round4, '丙技能说明'), 1);
	const before4 = stablePrefix(round3);
	assert.deepEqual(stablePrefix(round4).slice(0, before4.length - 1), before4.slice(0, -1), '未变化的目录行不触发重建');

	// 第 5 轮恢复甲技能：只激活一份有效条目，不复活多份旧目录。
	await writeSkill(vault, 'alpha', '甲技能说明');
	const round5 = await build(5, '第五轮整理。');
	assert.equal(count(round5, '甲技能说明'), 1, '恢复后同一项只出现一次');
	assert.equal(count(round5, '乙技能说明'), 1);
	assert.equal(count(round5, '丙技能说明'), 1);
	assert.equal(catalogSections(round5).filter(({ text }) => text.includes('甲技能说明')).length, 1);

	// 第 6 轮修改甲描述：旧描述撤下，新描述只出现一次，其余行不变。
	await writeSkill(vault, 'alpha', '甲技能新版说明');
	const round6 = await build(6, '第六轮整理。');
	assert.equal(count(round6, '甲技能说明'), 0, '改版后旧描述不残留');
	assert.equal(count(round6, '甲技能新版说明'), 1, '新版只出现一次');
	assert.equal(count(round6, '乙技能说明'), 1);
	assert.equal(count(round6, '丙技能说明'), 1);
	assert.equal(round6.messages.filter((message) => promptText(message).includes('甲技能说明')).length, 0);

	// 预算收紧到放不下任何目录行：不是撤销，旧行保持原样且不追加撤销说明；预算恢复也不重复。
	const savedBudget = settings.skillSettings!.catalogBudgetMaxTokens;
	settings.skillSettings!.catalogBudgetMaxTokens = 1;
	const tight = await build(7, '第七轮整理。');
	assert.equal(count(tight, '甲技能新版说明'), 1, '预算省略不当作撤销');
	assert.equal(count(tight, '乙技能说明'), 1);
	assert.equal(count(tight, '丙技能说明'), 1);
	assert.equal(count(tight, 'Previously delivered skill catalog has been revoked'), 0);
	settings.skillSettings!.catalogBudgetMaxTokens = savedBudget;
	const restoredBudget = await build(8, '第八轮整理。');
	assert.equal(count(restoredBudget, '甲技能新版说明'), 1);
	assert.equal(count(restoredBudget, '乙技能说明'), 1);
	assert.equal(count(restoredBudget, '丙技能说明'), 1);
});

void test('技能目录同名项按来源区分，旧会话重复目录去重且不因撤销误伤其他来源', async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-catalog-same-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const vault = join(root, 'vault'), shared = join(root, 'shared');
	await mkdir(vault); await mkdir(shared);
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' }, workspace: { getActiveFile: () => undefined } } as unknown as App;
	const settings = normalizeSettings(null);
	settings.skillSettings!.sharedDirectories = [shared];
	await writeSkill(vault, 'outline', '本库大纲说明');
	await mkdir(join(shared, 'outline'), { recursive: true });
	await writeFile(join(shared, 'outline', 'SKILL.md'), '---\nname: outline\ndescription: 共享大纲说明\n---\n说明正文');
	const { build } = await harness(vault, app, settings);
	const first = await build(1, '整理大纲。');
	assert.match(catalogText(first), /"source":"vault · outline"/u, '同名技能带来源选择器');
	assert.match(catalogText(first), /"source":"shared directory shared"/u);
	assert.equal(count(first, '本库大纲说明'), 1);
	assert.equal(count(first, '共享大纲说明'), 1);
	// 删除本库技能：只移除本库那一行，共享来源仍保留。
	await rm(join(vault, '.agents', 'skills', 'outline'), { recursive: true, force: true });
	const second = await build(2, '继续整理。');
	assert.equal(count(second, '本库大纲说明'), 0);
	assert.equal(count(second, '共享大纲说明'), 1);

	// 旧会话里残留多份完整目录（例如旧实现重复回放）：同一项只保留一份。
	const sharedLine = JSON.stringify(['outline', '共享大纲说明']);
	const duplicate: PromptCheckpoint[] = [1, 2].map((n) => ({
		after: n === 1 ? 0 : 3, key: 'skills',
		section: { tag: 'available-skills' as const, text: sharedLine },
	}));
	const oldUser = taskMessage({ conversationId: 'skill-catalog', instruction: '旧问题', refs: [] });
	const legacyRun: SavedRun = { request: { conversationId: 'skill-catalog', instruction: '旧问题', refs: [] },
		model: { providerId: 'test', model: 'test' }, promptCheckpoints: duplicate,
		state: { taskId: 'legacy-run', turn: 1, status: 'done', pendingCalls: [], messages: [oldUser, { role: 'assistant', content: '旧回答' }] } };
	const request = { conversationId: 'skill-catalog', instruction: '新问题', refs: [] };
	const ctx = {
		...baseContext(vault), ...conversationHistory({ id: 'skill-catalog', runs: [legacyRun] }, false, undefined, vault),
		task: { id: 'legacy-check', status: 'running' as const, createdAt: 0, updatedAt: 0, request },
		skillRun: createSkillRun(createSkillRegistry(app, settings, () => Promise.resolve(), { draft: async () => false, install: async () => false }),
			request, 32_000, new AbortController().signal),
		promptContext: createRunPromptContext([legacyRun], undefined, () => Promise.resolve()),
	} as unknown as RunContext;
	const legacy = await createContextBuilder(createToolRegistry([skillTools, deferredTools(() => [])]), app).build(ctx, [taskMessage(request)], 200_000);
	assert.equal(count(legacy, '共享大纲说明'), 1, '旧会话重复目录去重为一份');
});

void test('局部范围技能不固定在开场：随活动笔记/引用切换复核，开场字节不变且不重复或复活旧版', async t => {
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-local-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const mutable = { active: 'ProjectA/note.md' as string | null };
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' },
		workspace: { getActiveFile: () => mutable.active ? { path: mutable.active } : null } } as unknown as App;
	const settings = normalizeSettings(null);
	settings.skillSettings!.catalogBudgetMaxTokens = 100_000;
	await mkdir(join(vault, 'ProjectA'), { recursive: true });
	await writeFile(join(vault, 'note.md'), 'other');
	await writeFile(join(vault, 'ProjectA', 'note.md'), 'note');
	await writeSkill(vault, 'global', '全局稳定说明');
	const localDir = join(vault, 'ProjectA', '.agents', 'skills', 'local-skill');
	await mkdir(localDir, { recursive: true });
	await writeFile(join(localDir, 'SKILL.md'), '---\nname: local-skill\ndescription: 局部范围说明\n---\n正文');
	const { build } = await harness(vault, app, settings);

	const opening = (request: ModelRequest) => promptText(request.messages[0]!);
	const containsLocal = (request: ModelRequest) => request.messages.some((message) => promptText(message).includes('局部范围说明'));
	const localPosition = (request: ModelRequest) => request.messages.findIndex((message) => promptText(message).includes('局部范围说明'));

	const round1 = await build(1, '第一轮整理。');
	assert.match(opening(round1), /全局稳定说明/u);
	assert.doesNotMatch(opening(round1), /局部范围说明/u, '开场只固定全库等稳定技能');
	assert.ok(localPosition(round1) > 0, '局部技能放在本轮任务附近');
	const firstOpening = opening(round1);

	// 活动笔记切到根目录：首条消息不变，局部块随范围复核撤下；切回时只出现一次。
	mutable.active = 'note.md';
	const round2 = await build(2, '第二轮整理。');
	assert.equal(opening(round2), firstOpening, '作用域切换不改写首条');
	assert.equal(containsLocal(round2), false, '不再适用时局部块撤下');
	mutable.active = 'ProjectA/note.md';
	const round3 = await build(3, '第三轮整理。');
	assert.equal(opening(round3), firstOpening);
	assert.equal(count(round3, '局部范围说明'), 1, '切回后不重复也不复活多份');

	// 改版：旧行撤下，新行只追加一次。
	await writeFile(join(localDir, 'SKILL.md'), '---\nname: local-skill\ndescription: 局部范围新版说明\n---\n正文');
	const round4 = await build(4, '第四轮整理。');
	assert.equal(opening(round4), firstOpening);
	assert.equal(count(round4, '局部范围说明'), 0, '旧版描述撤下');
	assert.equal(count(round4, '局部范围新版说明'), 1);

	// 同名不同来源（项目局部与共享/全局）靠来源选择器区分，不互相覆盖。
	await writeSkill(vault, 'dup-local', '全局同名说明');
	const dupDir = join(vault, 'ProjectA', '.agents', 'skills', 'dup-local');
	await mkdir(dupDir, { recursive: true });
	await writeFile(join(dupDir, 'SKILL.md'), '---\nname: dup-local\ndescription: 局部同名说明\n---\n正文');
	const round5 = await build(5, '第五轮整理。');
	assert.equal(opening(round5), firstOpening, '新增局部同名技能不改写开场');
	assert.equal(count(round5, '全局同名说明'), 1);
	assert.equal(count(round5, '局部同名说明'), 1);
	assert.match(catalogText(round5), /"source":"shared directory|"source":"ProjectA|"source":"vault/u);

	// 旧记录兼容：旧检查点里没有范围元数据的条目按当前可适用性原位保留，不被误判为撤销。
	const legacyLine = JSON.stringify(['local-skill', '局部范围新版说明']);
	const legacy: PromptCheckpoint[] = [{ after: 0, key: 'skills', section: { tag: 'available-skills', text: legacyLine } }];
	const legacyUser = taskMessage({ conversationId: 'skill-catalog', instruction: '旧问题', refs: [] });
	const legacyRun: SavedRun = { request: { conversationId: 'skill-catalog', instruction: '旧问题', refs: [] },
		model: { providerId: 'test', model: 'test' }, promptCheckpoints: legacy,
		state: { taskId: 'legacy-local', turn: 1, status: 'done', pendingCalls: [], messages: [legacyUser, { role: 'assistant', content: '旧回答' }] } };
	const request = { conversationId: 'skill-catalog', instruction: '继续', refs: [] };
	const ctx = {
		...baseContext(vault), ...conversationHistory({ id: 'skill-catalog', runs: [legacyRun] }, false, undefined, vault),
		task: { id: 'legacy-local-check', status: 'running' as const, createdAt: 0, updatedAt: 0, request },
		skillRun: createSkillRun(createSkillRegistry(app, settings, () => Promise.resolve(), { draft: async () => false, install: async () => false }),
			request, 32_000, new AbortController().signal),
		promptContext: createRunPromptContext([legacyRun], undefined, () => Promise.resolve()),
	} as unknown as RunContext;
	const legacyBuilt = await createContextBuilder(createToolRegistry([skillTools, deferredTools(() => [])]), app).build(ctx, [taskMessage(request)], 200_000);
	assert.equal(count(legacyBuilt, '局部范围新版说明'), 1, '旧记录原位兼容且不重复追加');
});

void test('技能目录按 512 条元数据和 64 KiB 字节稳定分批，超出预算提示省略数量，增删与压缩不丢失或重复', async t => {
	// 纯函数：511、512、513 条与多字节字节上限稳定分批。
	const makeEntries = (count: number, text = 'desc') => Array.from({ length: count }, (_, index) => ({
		id: `s${String(index).padStart(4, '0')}`, version: 'a'.repeat(32), line: JSON.stringify([`s${String(index).padStart(4, '0')}`, `${text}${index}`]),
	}));
	assert.deepEqual(skillCatalogBatches(makeEntries(511)).batches.map((batch) => batch.length), [511]);
	assert.deepEqual(skillCatalogBatches(makeEntries(512)).batches.map((batch) => batch.length), [512]);
	assert.deepEqual(skillCatalogBatches(makeEntries(513)).batches.map((batch) => batch.length), [512, 1]);
	const multibyte = makeEntries(900, '日本語说明文本'.repeat(10));
	const split = skillCatalogBatches(multibyte);
	assert.ok(split.batches.length > 1, '多字节长说明按字节上限拆分');
	assert.equal(split.batches.reduce((sum, batch) => sum + batch.length, 0), 900);
	assert.ok(split.batches.every((batch) => batch.length <= 512 && Buffer.byteLength(batch.map((entry) => entry.line).join('\n')) <= 64 * 1024));
	assert.deepEqual(skillCatalogBatches(multibyte).batches.map((batch) => batch.map((entry) => entry.id)), split.batches.map((batch) => batch.map((entry) => entry.id)), '分批结果稳定');

	// 会话集成：513 条分两批写入检查点，读回不丢整块、不重复；删除条目和重开不重发旧块；预算省略有明确提示。
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-batch-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' }, workspace: { getActiveFile: () => undefined } } as unknown as App;
	const entries = makeEntries(513);
	const items = entries.map(({ id, version }) => ({ id, version }));
	let omitted = 0;
	const makeSkillRun = () => ({
		canUse: () => true,
		project: async (messages: Message[]) => ({
			messages, guidance: entries.map((entry) => entry.line).join('\n'),
			catalog: { items, listed: entries.map((entry) => ({ ...entry })), omitted },
		}),
	}) as unknown as RunContext['skillRun'];
	const builder = createContextBuilder(createToolRegistry([skillTools, deferredTools(() => [])]), app);
	const runs: SavedRun[] = [];
	const build = async (taskId: string, maxBytes = 400_000) => {
		const request = { conversationId: 'skill-batch', instruction: `整理 ${taskId}`, refs: [] };
		const checkpoints: PromptCheckpoint[] = [];
		const ctx = {
			...baseContext(vault), ...conversationHistory({ id: 'skill-batch', runs }, false, undefined, vault),
			task: { id: taskId, status: 'running' as const, createdAt: 0, updatedAt: 0, request },
			skillRun: makeSkillRun(), promptContext: createRunPromptContext(runs, undefined, async (item) => { checkpoints.push(item); }),
		} as unknown as RunContext;
		const user = taskMessage(request);
		const built = await builder.build(ctx, [user], maxBytes);
		await built.beforeSend?.('https://model.test/chat');
		await built.onDispatch?.('https://model.test/chat', 0);
		runs.push({ request, model: ctx.model, promptCheckpoints: checkpoints,
			state: { taskId, turn: 1, status: 'done', pendingCalls: [], messages: [user, { role: 'assistant', content: '完成。' }] } });
		return { built, checkpoints };
	};
	const first = await build('batch-1');
	const sections1 = catalogSections(first.built);
	assert.deepEqual(sections1.map(({ text }) => text.split('\n').length), [512, 1], '513 条拆成 512+1 两批');
	assert.ok(first.checkpoints.filter((item) => item.key === 'skills').every(isPromptCheckpoint), '每个检查点都通过读取端校验');
	assert.equal(first.checkpoints.filter((item) => item.key === 'skills').length, 2);
	assert.equal(count(first.built, 'desc512'), 1);

	// 第二、三次重开（同一目录、旧记录回放）：不重复追加已交付批次。
	const second = await build('batch-2');
	assert.equal(second.checkpoints.filter((item) => item.key === 'skills').length, 0);
	assert.equal(count(second.built, 'desc512'), 1);
	assert.equal(catalogSections(second.built).length, 2);

	// 预算省略：明确提示省略数量；旧行保持不当作撤销。
	omitted = 7;
	const omittedRun = await build('batch-3');
	assert.match(promptText(omittedRun.built.messages.at(-1)!), /Skill catalog omitted 7 skill\(s\)/u);
	assert.equal(count(omittedRun.built, 'Previously delivered skill catalog has been revoked'), 0);
	omitted = 0;
});

void test('旧开场混有已知局部技能（元数据无 projectScoped）时拆到任务附近，任务处已交付不重复，切换作用域不改首条', async t => {
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-legacy-local-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const mutable = { active: 'ProjectA/note.md' as string | null };
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' },
		workspace: { getActiveFile: () => mutable.active ? { path: mutable.active } : null } } as unknown as App;
	const settings = normalizeSettings(null);
	settings.skillSettings!.catalogBudgetMaxTokens = 100_000;
	await mkdir(join(vault, 'ProjectA'), { recursive: true });
	await writeFile(join(vault, 'ProjectA', 'note.md'), 'note');
	await writeSkill(vault, 'global', '全库稳定说明');
	const localDir = join(vault, 'ProjectA', '.agents', 'skills', 'local-skill');
	await mkdir(localDir, { recursive: true });
	await writeFile(join(localDir, 'SKILL.md'), '---\nname: local-skill\ndescription: 局部迁移说明\n---\n正文');
	const registry = createSkillRegistry(app, settings, () => Promise.resolve(), { draft: async () => false, install: async () => false });
	const scopeRequest = { conversationId: 'legacy-local', instruction: '旧问题', refs: [] };
	const projected = await createSkillRun(registry, scopeRequest, 32_000, new AbortController().signal).project([], true, undefined, '');
	const localEntry = projected.catalog?.listed.find((entry) => entry.projectScoped);
	const stableEntry = projected.catalog?.listed.find((entry) => !entry.projectScoped && entry.line.includes('全库稳定说明'));
	assert.ok(localEntry && stableEntry, '应同时发现稳定技能与局部技能');
	const legacyOpeningSection = (localLine: { id: string; version: string; line: string }) => ({
		tag: 'available-skills' as const,
		text: [stableEntry.line, localLine.line].join('\n'),
		// 旧记录没有 projectScoped 标记。
		catalog: [{ id: stableEntry.id, version: stableEntry.version }, { id: localLine.id, version: localLine.version }],
	});
	const legacyRun = (taskSection?: PromptCheckpoint['section']): SavedRun => ({
		request: { conversationId: 'legacy-local', instruction: '旧问题', refs: [] },
		model: { providerId: 'test', model: 'test' },
		promptCheckpoints: [{ after: 0, key: 'skills', section: legacyOpeningSection(localEntry) },
			...(taskSection ? [{ after: 1, key: 'skills', section: taskSection }] : [])],
		state: { taskId: 'legacy-local-run', turn: 1, status: 'done', pendingCalls: [], messages: [
			taskMessage({ conversationId: 'legacy-local', instruction: '旧问题', refs: [] }), { role: 'assistant', content: '旧回答' }] },
	});
	const builder = createContextBuilder(createToolRegistry([skillTools, deferredTools(() => [])]), app);
	const buildNext = async (runs: SavedRun[]) => {
		const request = { conversationId: 'legacy-local', instruction: '继续任务。', refs: [] };
		const checkpoints: PromptCheckpoint[] = [];
		const ctx = {
			...baseContext(vault), ...conversationHistory({ id: 'legacy-local', runs }, false, undefined, vault),
			task: { id: 'legacy-next', status: 'running' as const, createdAt: 0, updatedAt: 0, request },
			skillRun: createSkillRun(createSkillRegistry(app, settings, () => Promise.resolve(), { draft: async () => false, install: async () => false }),
				request, 32_000, new AbortController().signal),
			promptContext: createRunPromptContext(runs, undefined, async (item) => { checkpoints.push(item); }),
		} as unknown as RunContext;
		const user = taskMessage(request);
		const built = await builder.build(ctx, [user], 200_000);
		await built.beforeSend?.('https://model.test/chat');
		await built.onDispatch?.('https://model.test/chat', 0);
		return { built, run: { request, model: ctx.model, promptCheckpoints: checkpoints,
			state: { taskId: 'legacy-next', turn: 1, status: 'done' as const, pendingCalls: [], messages: [user, { role: 'assistant' as const, content: '完成。' }] } } };
	};
	for (const alreadyAtTask of [false, true]) {
		const taskSection = alreadyAtTask ? { tag: 'available-skills' as const, text: localEntry.line,
			catalog: [{ id: localEntry.id, version: localEntry.version }] } : undefined;
		const first = await buildNext([legacyRun(taskSection)]);
		const opening = promptText(first.built.messages[0]!);
		assert.match(opening, /全库稳定说明/u);
		assert.doesNotMatch(opening, /局部迁移说明/u, '旧开场里的局部技能被拆出');
		assert.equal(count(first.built, '局部迁移说明'), 1, alreadyAtTask ? '任务处已交付不重复' : '局部技能补到任务附近一次');
		assert.ok(first.built.messages.findIndex((message) => promptText(message).includes('局部迁移说明')) > 0, '局部技能不回到开场');
		const runs = [legacyRun(taskSection), first.run];
		// 切换作用域不再改首条，局部块按范围撤下。
		mutable.active = null;
		const root = await buildNext(runs);
		assert.equal(promptText(root.built.messages[0]!), opening, '切换到无局部范围不改写首条');
		assert.equal(count(root.built, '局部迁移说明'), 0);
		mutable.active = 'ProjectA/note.md';
		const back = await buildNext([...runs, root.run]);
		assert.equal(promptText(back.built.messages[0]!), opening, '切回局部范围仍不改写首条');
		assert.equal(count(back.built, '局部迁移说明'), 1, '切回后不重复');
	}
});
