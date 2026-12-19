import { createHash } from 'node:crypto';
import { promptText } from '../context/promptXml';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { App } from 'obsidian';
import { createSkillRegistry } from '../context/skills';
import { createSkillRun, renderSkillCatalog } from '../context/skillRun';
import { createContextBuilder, taskMessage } from '../context/contextBuilder';
import { historicalMessages } from '../context/conversationHistory';
import { createRunContext } from '../runContext';
import { normalizeSettings } from '../settings/defaults';
import { createTask } from '../taskManager';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { skillTools } from '../../tools/skillTools';
import { deferredTools } from '../../tools/deferredTools';
import { installSharedPackage } from '../../skills/installTarget';
import { parseSkillReadReceipt, skillReadName } from '../../skills/readReceipt';
import type { Message, TaskRequest } from '../../types';

void test('技能从真实文件发现，点名首次投递，自动加载按页重验并服从当前权限', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-run-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const vault = join(root, 'vault'), shared = join(root, 'shared');
	await mkdir(vault);
	const config = normalizeSettings(null);
	config.skillSettings!.sharedDirectories = [shared];
	const body = '先摘录引文，再标注出处。';
	for (const [base, label] of [[join(vault, '小说', '.agents', 'skills'), '项目'], [shared, '个人']]) {
		const skill = join(base!, 'outline');
		await mkdir(join(skill, 'agents'), { recursive: true });
		await writeFile(join(skill, 'SKILL.md'), `---\nname: outline\ndescription: 整理章节提纲\n---\n${label} ${body}`);
		await writeFile(join(skill, 'example.md'), label + '资源内容' + 'a'.repeat(21000));
		await writeFile(join(skill, 'agents/openai.yaml'), `interface:\n  display_name: "${label}提纲"\npolicy:\n  allow_implicit_invocation: ${label === '个人'}\n`
			+ 'dependencies:\n  tools:\n    - type: mcp\n      value: example\n');
	}
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' },
		workspace: { getActiveFile: () => ({ path: '小说/第一章.md' }) } } as unknown as App;
	let connected = false;
	const registry = createSkillRegistry(app, config, () => Promise.resolve(), { draft: async () => false, install: async () => false },
		(name) => name === 'example' && connected);
	const list = await registry.list();
	const options = list.filter((s) => s.name === 'outline');
	assert.equal(options.length, 2);
	const local = options.find((s) => !s.implicit)!, personal = options.find((s) => s.implicit)!;
	assert.ok(local.displayName === '项目提纲' && personal.displayName === '个人提纲');
	assert.equal((await registry.list([], '')).filter((s) => s.name === 'outline').length, 1);
	assert.equal(list.filter((s) => s.sourceLabel === '内置').length, 8);
	const signal = new AbortController().signal;
	const request: TaskRequest = { conversationId: 'chat', instruction: '$outline 帮我写', refs: [], skillScope: registry.scope() };
	const runtime = createSkillRun(registry, request, 32_000, signal);
	await assert.rejects(runtime.project([taskMessage(request)], true), /选择来源/);
	request.skillMentions = [{ id: local.id, name: local.name, start: 0, end: 8 }];
	const task = createTask(request);
	const ctx = await createRunContext(task, { cwd: vault, model: { model: 'test', providerId: 'test' }, observer: {}, signal }, '.test-settings', () => true, true);
	ctx.skillRun = runtime;
	const tools = createToolRegistry([skillTools, deferredTools(() => tools.all())]);
	const builder = createContextBuilder(tools);
	const initial = taskMessage(request);
	const first = await builder.build(ctx, [initial], 100_000);
	assert.ok(first.messages.some((m) => promptText(m).includes('项目 ' + body)));
	assert.ok(!first.messages.some((m) => promptText(m).includes('个人 ' + body)));
	assert.ok(!first.system!.includes('项目 ' + body));
	// 只剩技能清单一个按需项时直接给出，不再为它挂两个通道定义。
	assert.deepEqual(first.tools.map((s) => s.name).sort(), ['list_skills', 'read_skill']);
	assert.equal(tools.find('list_skill_files'), undefined);
	assert.doesNotMatch(initial.content, /摘录/);
	const executor = createToolExecutor(tools);
	const lookup = (input: Record<string, unknown>) => executor.execute({ id: 'lookup', name: 'list_skills', input }, { ...ctx, app });
	const catalog = (await lookup({})).content;
	assert.ok(!catalog.includes(root) && !first.system!.includes(root) && first.messages.every((m) => !promptText(m).includes(root)));
	const catalogItems = (text: string) => (JSON.parse(text) as { items: { name: string; id: string; source: string }[] }).items;
	const identities = catalogItems(catalog).filter((skill) => skill.name === 'outline');
	assert.equal(identities.length, 2);
	const project = first.messages.flatMap(({ promptSections }) => promptSections ?? []).find(({ tag }) => tag === 'available-skills')?.text ?? '';
	const localReference = identities.find(({ source }) => source === '小说 · outline')!.id;
	const personalReference = identities.find(({ source }) => source === 'shared directory shared')!.id;
	assert.ok(project.split('\n').includes(JSON.stringify([{ name: 'outline', source: 'shared directory shared' }, '整理章节提纲'])));
	assert.doesNotMatch(project, /s_[\w-]{12}|只适用于本轮|read_skill/u);
	assert.match(personalReference, /^s_[\w-]{12}$/u);
	const readByName = (source?: string) => executor.execute({ id: 'read-name', name: 'read_skill',
		input: { id: 'outline', ...(source && { source }) } }, { ...ctx, app });
	assert.match((await readByName()).content, /Multiple skills share this name/u);
	assert.equal(parseSkillReadReceipt((await readByName('小说 · outline')).content)?.id, local.id);
	assert.equal(parseSkillReadReceipt((await readByName('shared directory shared')).content)?.id, personal.id);
	assert.equal((await readByName('其他来源')).isError, true);
	const localReceipt = await runtime.read(localReference, 'example.md', 0);
	assert.equal((JSON.parse(localReceipt.split('\n').at(-1)!) as { id: string }).id, local.id);
	assert.deepEqual(catalogItems((await lookup({ offset: 1 })).content), catalogItems(catalog).slice(1));
	const filenames = (await lookup({ id: personalReference })).content;
	assert.match(filenames, /example\.md/u);
	assert.doesNotMatch(filenames, /资源内容/u);
	assert.equal((await lookup({ id: personalReference, offset: 0 })).isError, true);
	assert.equal((await lookup({ id: '' })).isError, true);
	const listings: Message[] = ['list_skills', 'list_skill_files'].flatMap((name): Message[] => [
		{ role: 'assistant', content: '', toolCalls: [{ id: name, name, input: { id: personalReference } }] },
		{ role: 'tool', toolCallId: name, toolName: name, content: filenames },
	]);
	const withLists = await builder.build(ctx, [initial, ...listings], 100_000);
	assert.deepEqual(withLists.messages.filter((m) => m.role === 'tool').map((m) => m.content), [filenames, filenames]);
	assert.ok(!historicalMessages(listings).some((m) => m.content.includes('example.md')));
	await writeFile(join(shared, 'outline/template.md'), '新模板');
	await assert.rejects(withLists.beforeSend!('https://example.test/model'), /技能文件已变化/u);
	const localText = await readFile(local.id, 'utf8');
	const skillResult = await runtime.read(localReference, 'SKILL.md', 0);
	const skillReceipt = parseSkillReadReceipt(skillResult)!;
	assert.equal(skillReadName(skillResult, skillReceipt), 'outline');
	const { name: _name, fileDigest, ...oldReceipt } = skillReceipt;
	assert.notEqual(fileDigest, skillReceipt.digest);
	assert.equal(skillReadName(skillResult, oldReceipt), 'outline');
	assert.equal(await registry.readRecorded(oldReceipt, request.skillScope!), localText);
	connected = true;
	assert.match(await registry.read(personal), /External tool service example is connected/u);
	assert.equal(await registry.readRecorded(oldReceipt, request.skillScope!), localText);
	assert.equal(await registry.readRecorded(skillReceipt, request.skillScope!), localText);
	await assert.rejects(registry.readRecorded(skillReceipt, []), /outside the current authorized scope/u);
	await writeFile(local.id, localText + '\n修改后的内容');
	await assert.rejects(registry.readRecorded(skillReceipt, request.skillScope!), /Skill file has changed/u);
	await writeFile(local.id, localText.replace('name: outline', 'name: renamed'));
	await assert.rejects(runtime.read(local.id, 'example.md', 0), /explicit user selection/u);
	assert.doesNotMatch(await runtime.list(0), /"renamed"/);
	await writeFile(local.id, localText);
	const receipt = await runtime.read(personalReference, 'example.md', 0);
	// 名称读取和旧标识读取都保存同一种可核对的回执。
	const builtin = list.find((s) => s.sourceLabel === '内置' && s.implicit)!;
	const namedReceipt = await runtime.read(builtin.name, 'SKILL.md', 0);
	assert.equal((JSON.parse(namedReceipt.split('\n').at(-1)!) as { id: string }).id, builtin.id);
	const call: Message = { role: 'assistant', content: '', toolCalls: [{ id: 'read1', name: 'read_skill', input: { id: personalReference, file: 'example.md' } }] };
	const result: Message = { role: 'tool', content: receipt, toolCallId: 'read1', toolName: 'read_skill' };
	const next = await builder.build(ctx, [initial, call, result], 100_000);
	assert.match(next.messages.find(({ toolCallId }) => toolCallId === 'read1')!.content, /个人资源内容[\s\S]*Next page offset=20000/u);
	assert.ok(!next.messages.find(({ toolCallId }) => toolCallId === 'read1')!.content.includes(root));
	assert.doesNotMatch(receipt, /资源内容/u);
	await writeFile(join(shared, 'outline/example.md'), '已更新的资源');
	assert.match((await builder.build(ctx, [initial, call, result], 100_000)).messages.find(({ toolCallId }) => toolCallId === 'read1')!.content, /re-read/iu);
	// Windows 上创建文件符号链接需要开发者模式或管理员权限。
	if (process.platform !== 'win32') {
		await symlink(join(root, 'outside'), join(shared, 'outline/outside.md'));
		await writeFile(join(root, 'outside'), '外部文件');
		await assert.rejects(runtime.read(personal.id, 'outside.md', 0), /授权目录/);
	}
	await registry.library.install(await registry.library.previewLocal(join(vault, '小说', '.agents', 'skills', 'outline')));
	const managed = (await registry.list()).find((skill) => skill.managed === 'outline')!;
	assert.match(await registry.read(managed), /example: connected/u);
	assert.equal((await registry.library.checkDependencies('outline'))[0]?.ready, true);
	connected = false;
	assert.equal((await registry.library.checkDependencies('outline'))[0]?.ready, false);
	assert.match(await registry.read(personal), /External tool service example is not connected/u);
	config.skillSettings!.sharedDirectories = [];
	assert.equal((await lookup({ id: personalReference })).isError, true);
	assert.equal((await readByName('shared directory shared')).isError, true);
	const revoked = await builder.build(ctx, [initial, ...listings], 100_000);
	for (const { toolName } of listings.filter((m) => m.role === 'tool')) {
		assert.match(revoked.messages.find((m) => m.toolName === toolName)?.content ?? '', /catalog is stale/u);
	}
	await assert.rejects(runtime.read(personalReference, 'SKILL.md', 0), /outside this turn/u);
	await registry.setEnabled(local.id, false);
	await assert.rejects(registry.readRecorded(skillReceipt, request.skillScope!), /Skill is disabled/u);
	await assert.rejects(builder.build(ctx, [initial], 100_000), /已停用/);
	const tiny = renderSkillCatalog(list, { ...config.skillSettings!, catalogBudgetMaxTokens: 1 });
	assert.ok(tiny.omitted.length && tiny.list === '');
});

void test('扫描缺项时仍能按当前笔记推荐和读取技能，手动选择不受推荐规则限制', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-paths-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const vault = join(root, 'vault'), shared = join(root, 'shared');
	await mkdir(vault);
	const rules = [
		{ name: 'weekly', pattern: '会议/周报.md' },
		{ name: 'meeting', pattern: '会议/' },
		{ name: 'research', pattern: '研究/**/*.md' },
	];
	const writeSkill = async (name: string, pattern: string) => {
		const dir = join(shared, name);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: 任务说明\npaths: [${JSON.stringify(pattern)}]\n---\n请按要求完成。`);
	};
	await Promise.all(rules.map(({ name, pattern }) => writeSkill(name, pattern)));
	const settings = normalizeSettings(null);
	settings.skillSettings!.sharedDirectories = [shared, join(root, 'missing')];
	let active = '会议/周报.md';
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' },
		workspace: { getActiveFile: () => ({ path: active }) } } as unknown as App;
	const registry = createSkillRegistry(app, settings, async () => {}, { draft: async () => false, install: async () => false });
	const signal = new AbortController().signal;
	const request: TaskRequest = { conversationId: 'chat', instruction: '帮我整理', refs: [] };
	const current = createSkillRun(registry, request, 32_000, signal, 'current');
	const preview = await current.project([taskMessage(request)], true);
	assert.doesNotMatch(preview.guidance, /扫描有异常/u);
	assert.match(preview.guidance, /"weekly"[\s\S]*"meeting"|"meeting"[\s\S]*"weekly"/u);
	assert.ok(!preview.guidance.includes(root));
	const listing = JSON.parse(await current.list(0)) as { incomplete: boolean; items: { name: string; id: string }[] };
	assert.equal(listing.incomplete, true);
	const weekly = listing.items.find(({ name }) => name === 'weekly')!.id;
	assert.match(await current.read(weekly, 'SKILL.md', 0), /weekly/u);

	active = '会议/复盘.md';
	const other = createSkillRun(registry, request, 32_000, signal, 'other');
	const next = await other.project([taskMessage(request)], true);
	assert.match(next.guidance, /"meeting"/u);
	assert.doesNotMatch(next.guidance, /"weekly"|"research"/u);
	await assert.rejects(other.read(weekly, 'SKILL.md', 0), /outside this turn/u);
	const attached = { ...request, refs: [{ path: '研究/文献/来源.md' }] };
	const withAttachment = await createSkillRun(registry, attached, 32_000, signal).project([taskMessage(attached)], true);
	assert.match(withAttachment.guidance, /"research"/u);
	assert.doesNotMatch(withAttachment.guidance, /"meeting"|"weekly"/u);
	const folder = { ...request, refs: [{ path: '会议', kind: 'folder' as const }] };
	assert.match((await createSkillRun(registry, folder, 32_000, signal).project([], true)).guidance, /"meeting"/u);
	const manual = { ...request, instruction: '$weekly 帮我整理' };
	const delivered = (await createSkillRun(registry, manual, 32_000, signal).project([], true)).instructionsByMessage.get('') ?? [];
	assert.match(delivered.map((item) => item.text).join('\n\n'), /请按要求完成/u);
	// 每条技能正文都要能追回到具体文件与那一版内容。
	assert.ok(delivered.length > 0);
	assert.ok(delivered.every((item) => item.source?.kind === 'skill' && /^[a-f0-9]{64}$/u.test(item.source.fingerprint)));
	// 同时选用多个技能：逐条来源各自独立，拼接正文仍与原来一字不差。
	const both = { ...request, instruction: '$weekly $meeting 一起整理' };
	const pair = (await createSkillRun(registry, both, 32_000, signal).project([], true)).instructionsByMessage.get('') ?? [];
	assert.equal(pair.length, 2);
	assert.equal(new Set(pair.map((item) => item.source!.path)).size, 2);
	assert.ok(pair.every((item) => item.source!.fingerprint === createHash('sha256').update(item.text.split('\n').slice(1).join('\n')).digest('hex')));
	assert.match(pair.map((item) => item.text).join('\n\n'), /weekly/u);
	assert.match(pair.map((item) => item.text).join('\n\n'), /meeting/u);
	await writeSkill('weekly', '会议/另一天.md');
	await assert.rejects(preview.beforeSend!(), /技能权限或目录已变化/u);
	await assert.rejects(current.read(weekly, 'SKILL.md', 0), /outside this turn/u);
});

void test('用户选定的共享保存目标独立于本库，重复安装保留原件', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-share-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const pkg = { name: 'my-skill', source: { kind: 'agent' as const }, files: [{ path: 'SKILL.md', data: Buffer.from('说明') }] };
	const signal = new AbortController().signal;
	await assert.rejects(installSharedPackage(pkg, root, () => [], signal), /已失效/);
	await installSharedPackage(pkg, root, () => [root], signal);
	await assert.rejects(installSharedPackage(pkg, root, () => [root], signal), /已有同名/);
	assert.equal(await readFile(join(root, 'my-skill/SKILL.md'), 'utf8'), '说明');
});

void test('创建预览只写入确认的位置，同名草稿保留原件', async (t) => {
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-review-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const shared = join(vault, 'shared'), configDir = join(vault, '.test-settings');
	await Promise.all([mkdir(shared), mkdir(configDir)]);
	const settings = normalizeSettings(null);
	settings.skillSettings!.sharedDirectories = [shared, configDir];
	let target: string | undefined;
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' } } as unknown as App;
	const registry = createSkillRegistry(app, settings, async () => {}, {
		async draft(content, save) { await save(content, target); return true; }, install: async () => false,
	});
	const signal = new AbortController().signal;
	const draft = '---\nname: review-example\ndescription: 检查保存位置\n---\n原文';
	await registry.propose(draft, signal);
	await assert.rejects(registry.propose(draft + '修改', signal), /already exists/u);
	assert.match(await registry.library.readFile('review-example', 'SKILL.md'), /原文$/);
	target = shared;
	await registry.propose(draft + '共享', signal);
	assert.match(await readFile(join(shared, 'review-example/SKILL.md'), 'utf8'), /原文共享$/);
	target = configDir;
	await assert.rejects(registry.propose(draft, signal), /配置目录/);
});

void test('技能清单按中文实际字节计算容量，公平保留说明和完整字符', () => {
	const skill = { name: '笔记', id: '本库', enabled: true, implicit: true, manual: true, sourceLabel: '库', description: '📖提纲'.repeat(80) };
	const settings = { ...normalizeSettings(null).skillSettings!, catalogBudgetMaxTokens: 35 };
	const { list, omitted, shortened } = renderSkillCatalog([skill, { ...skill, id: '共享', sourceLabel: '共享' }], settings, 100_000);
	const lines = list.split('\n');
	assert.equal(lines.length, 2);
	assert.deepEqual(omitted, []);
	assert.ok(shortened);
	assert.ok(lines.reduce((sum, line) => sum + Math.ceil((Buffer.byteLength(line) + 1) / 4), 0) <= 35);
	for (const line of lines) assert.match((JSON.parse(line) as [object, string])[1], /^📖/u);
});
