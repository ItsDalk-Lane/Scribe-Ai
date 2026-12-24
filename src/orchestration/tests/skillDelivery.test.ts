import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { App } from 'obsidian';
import { createContextBuilder, taskMessage } from '../context/contextBuilder';
import type { SavedContextDelivery } from '../context/contextDelivery';
import { createSkillRun } from '../context/skillRun';
import { createSkillRegistry } from '../context/skills';
import { createRunContext } from '../runContext';
import { normalizeSettings } from '../settings/defaults';
import { createTask } from '../taskManager';
import { createToolRegistry } from '../../tools';
import { deferredTools } from '../../tools/deferredTools';
import { skillTools } from '../../tools/skillTools';
import type { Message, TaskRequest } from '../../types';

const body = '先摘录引文，再标注出处。';

void test('插话里点选的技能正文记在插话编号上：回放时回到插话而不是当轮提问，说明改版后只在插话上留一句说明', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-skill-steer-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const vault = join(root, 'vault');
	await mkdir(join(vault, '.agents', 'skills', 'outline'), { recursive: true });
	const skillFile = join(vault, '.agents', 'skills', 'outline', 'SKILL.md');
	const write = (text: string) => writeFile(skillFile, `---\nname: outline\ndescription: 整理章节提纲\ndisable-model-invocation: true\n---\n${text}`);
	await write(body);
	const app = { vault: { adapter: { getBasePath: () => vault }, configDir: '.test-settings' } } as unknown as App;
	const registry = createSkillRegistry(app, normalizeSettings(null), () => Promise.resolve(), { draft: async () => false, install: async () => false });
	const outline = (await registry.list()).find((skill) => skill.name === 'outline')!;
	const signal = new AbortController().signal;
	const instruction = '$outline 再补充一点';
	const steering: TaskRequest = { conversationId: 'chat', instruction, refs: [], skillMentions: [{ id: outline.id, name: 'outline', start: 0, end: 8 }], skillScope: [], skillNotePaths: [] };
	// 与运行时一致：插话是带上点选的提问，另带插话编号。
	const steer: Message = { ...taskMessage(steering), id: 'steer:note', steerAt: 1 };
	const tools = createToolRegistry([skillTools, deferredTools(() => tools.all())]);
	const builder = createContextBuilder(tools, app);
	const written: SavedContextDelivery[] = [];
	const context = async (instruction: string, history: Message[], saved: Map<string, readonly SavedContextDelivery[]>) => {
		const request: TaskRequest = { conversationId: 'chat', instruction, refs: [] };
		const ctx = await createRunContext(createTask(request), { cwd: vault, model: { providerId: 'test', model: 'test' }, observer: {}, signal },
			'.test-settings', () => true, false, 'full-access');
		ctx.skillRun = createSkillRun(registry, request, 32_000, signal);
		ctx.history = history;
		ctx.historySources = new Map(history.map((message, messageIndex) => [message, { source: { taskId: 'turn', messageIndex }, original: message }]));
		ctx.delivered = { saved, record: async (deliveries) => { written.push(...deliveries); } };
		return { ctx, current: [taskMessage(request)] };
	};
	const onSteer = (request: { messages: Message[] }) => request.messages.find(({ id }) => id === 'steer:note')?.promptSections;
	const assertDelivered = (sections: { text: string }[] | undefined) => assert.ok(
		sections?.length === 1 && sections[0]!.text.startsWith('Skill outline (id s_') && sections[0]!.text.endsWith('\n' + body), '插话上是当初交付的那份正文');

	// 首次交付：当轮提问里没有点选，正文只挂在插话上；请求没有发出之前不写记录，发出后记录的锚点是插话编号。
	const first = await context('整理提纲', [], new Map());
	const delivered = await builder.build(first.ctx, [...first.current, steer], 200_000);
	assertDelivered(onSteer(delivered));
	assert.equal(written.length, 0, '没发出不写');
	await delivered.commitTools?.();
	const [record] = written;
	assert.ok(record?.kind === 'skills');
	assert.deepEqual(record.selected.map(({ anchor }) => anchor), ['steer:note'], '记在插话编号上');
	assert.deepEqual(record.receipts, []);

	// 续聊：历史里的插话带着同一份正文回到插话上，当轮提问上没有。
	const history: Message[] = [first.current[0]!, steer, { role: 'assistant', content: '好的。' }];
	const next = await context('继续', history, new Map([['turn', written]]));
	const replayed = await builder.build(next.ctx, next.current, 200_000);
	assert.deepEqual(onSteer(replayed), onSteer(delivered));
	assert.equal(replayed.messages.find(({ content }) => content === '整理提纲')?.promptSections, undefined, '不挂到当轮提问上');

	// 插话之后说明改版：只在插话上留一句说明，旧正文与新版都不发送。
	await write('整理之后的新版说明。');
	const later = await context('继续', history, new Map([['turn', written]]));
	const afterEdit = await builder.build(later.ctx, later.current, 200_000);
	assert.match(afterEdit.messages.find(({ id }) => id === 'steer:note')?.promptSections?.[0]?.text ?? '', /omitted now/u);
	assert.doesNotMatch(JSON.stringify(afterEdit.messages), /先摘录引文|整理之后的新版说明/u);
});
