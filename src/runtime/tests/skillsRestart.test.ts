import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { App } from 'obsidian';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SavedContextDelivery } from '../../orchestration/context/contextDelivery';
import type { ModelRequest, RunContext, RunState, ToolCall } from '../../types';
import { omittedSkillContent, skillTools } from '../../tools/skillTools';
import { emptyModelResponse, fixture } from './agentFixture';
import { ask, assertStablePrefix, defaultModules, restart, scripted, text, type RestartOptions, type Scripted, type Step, type Store } from './deliveryFixture';

const body = '先摘录引文，再标注出处。';
const revised = '整理之后的新版说明。';
const front = '---\nname: outline\ndescription: 整理章节提纲\ndisable-model-invocation: true\n---\n';
const skillSource = front + body;
const reviewSource = '---\nname: review\ndescription: 复查引文出处\n---\n逐条核对引文。';
/** 超过一页（两万字符）的配套资料：回执带续读位置。 */
const companion = '配套资料。' + '例句内容。'.repeat(5_000);
const notice = /^Skill outline \(id s_[\w-]{12}\) · SKILL\.md\nThis skill text was delivered earlier but is omitted now: /u;
const omitted = /^\(History\) Previous skill content was omitted; re-read it under this turn’s permissions if needed\.$/u;
const receiptHead = /^outline \(id s_[\w-]{12}\) · example\.md\n配套资料。/u;
const privateText = /先摘录引文|整理之后的新版说明|例句内容/u;
const reply = (content: string, calls: ToolCall[] = []) => emptyModelResponse(content, calls);
const read = (skill: string, file: string): ToolCall => ({ id: `read-${skill}-${file}`, name: 'read_skill', input: { id: skill, file } });
const skillSections = (request: ModelRequest) => request.messages.flatMap(({ promptSections }) => promptSections ?? [])
	.filter(({ tag }) => tag === 'skill-instructions').map(({ text: value }) => value);
const catalogLines = (request: ModelRequest) => request.messages.flatMap(({ promptSections }) => promptSections ?? [])
	.filter(({ tag }) => tag === 'available-skills').flatMap(({ text: value }) => value.split('\n').filter(Boolean));
const omittedNotice = (request: ModelRequest) => text(request).split('\n').find((line) => line.includes('Skill catalog omitted')) ?? '';
const toolNamesOf = (request: ModelRequest) => request.tools.map(({ name }) => name);
const receipt = (request: ModelRequest, id: string) => request.messages.find(({ toolCallId }) => toolCallId === id)!;
const skillsOf = async (store: Store, id: string) => (await store.load(id)).runs.flatMap((run) => run.deliveries ?? [])
	.filter((delivery): delivery is Extract<SavedContextDelivery, { kind: 'skills' }> => delivery.kind === 'skills');
/** 分叉出的对话有自己的交互视图目录，开头那条状态卡不同；从第一条真实消息起应与原对话逐字节一致。 */
const afterStatusCard = (request: ModelRequest, length: number) => JSON.stringify(request.messages.slice(1, length));
/** 点选的 outline 说明原样出现；正文连同文件头一起交付。 */
const assertSelected = (value: string | undefined) => assert.ok(value?.startsWith('Skill outline (id s_') && value.endsWith('\n' + skillSource),
	`点选的技能正文原样交付：${JSON.stringify(value?.slice(0, 160))}`);
/** 自动读取的 review 说明原样出现，并列出配套文件。 */
const assertReview = (value: string | undefined) => assert.ok(value?.startsWith('review (id s_') && value.endsWith(` · SKILL.md\n${reviewSource}\nCompanion files:\nSKILL.md`),
	`自动读取的说明原样交付：${JSON.stringify(value?.slice(0, 160))}`);

/** 笔记库根目录下两项技能：outline 只限用户点选，带一份很长的配套资料；review 可由模型自动读取。 */
async function vault(t: TestContext) {
	const { app, cwd } = await fixture(t);
	const outline = join(cwd, '.agents', 'skills', 'outline');
	const review = join(cwd, '.agents', 'skills', 'review');
	await mkdir(join(outline, 'agents'), { recursive: true });
	await mkdir(review, { recursive: true });
	const files = { skill: join(outline, 'SKILL.md'), example: join(outline, 'example.md'), review: join(review, 'SKILL.md') };
	const restore = () => Promise.all([writeFile(files.skill, skillSource), writeFile(files.example, companion), writeFile(files.review, reviewSource)]);
	await restore();
	const root = await realpath(cwd);
	return { app, cwd, files, restore, outlineDir: outline, reviewDir: review, ids: {
		outline: join(root, '.agents', 'skills', 'outline', 'SKILL.md'), review: join(root, '.agents', 'skills', 'review', 'SKILL.md') } };
}

/** 与真实插件一致：技能注册表存在时技能工具可见、可调用。 */
const open = (app: App, service: Scripted['service'], options: Partial<Omit<RestartOptions, 'service'>> = {}) =>
	restart(app, { service, modules: (all) => defaultModules(all, [skillTools]), ...options });
/** 与聊天输入框一致：提问里带着 `$` 菜单给出的点选（来源标识与起止位置），续做时据此恢复点选。 */
const askSkill = async (sessions: ReturnType<typeof restart>['sessions'], conversationId: string, id: string) => {
	const run = await sessions.submit({ conversationId, instruction: first, refs: [], skillMentions: [{ id, name: 'outline', start: 0, end: 8 }] }, {},
		undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	return run;
};
const denyReadSkill = (ctx: RunContext) => {
	const policy = ctx.permissions;
	ctx.permissions = { ...policy, get executionMode() { return policy.executionMode; },
		canCallTool: (tool) => tool.name !== 'read_skill' && policy.canCallTool(tool) };
};
const first = '$outline 帮我整理提纲。';

/** 第一轮：点选 outline，模型接着读它的配套资料，并自动读取 review 的说明。 */
const firstTurn: Step[] = [
	(request) => {
		assertSelected(skillSections(request)[0]);
		assert.equal(skillSections(request).length, 1, '读取之前不交付其他正文');
		const question = request.messages.findLastIndex(({ content, taskPrompt }) => Boolean(taskPrompt) && content === first);
		assert.ok(request.messages[question]?.promptSections?.[0]?.text === skillSections(request)[0], '点选的技能正文挂在当轮提问上');
		return reply('', [read('outline', 'example.md'), read('review', 'SKILL.md')]);
	},
	(request) => {
		assert.match(receipt(request, 'read-outline-example.md').content, receiptHead, '配套资料按普通回执正文交付');
		assert.match(receipt(request, 'read-outline-example.md').content, /Next page offset=20000$/u, '超过一页的部分提示续读位置');
		assertReview(receipt(request, 'read-review-SKILL.md').promptSections?.[0]?.text);
		assert.equal(receipt(request, 'read-review-SKILL.md').content, '');
		return reply('第一轮完成。');
	},
];

void test('技能正文：点选的正文与 read_skill 回执在续聊、分叉与重启后原位置原样回放，记录里不保存正文', async t => {
	const { app, ids } = await vault(t);
	const live = scripted([...firstTurn, '第二轮完成。', '第三轮完成。']);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const turn = await askSkill(before.sessions, id, ids.outline);
	await ask(before.sessions, id, '继续。');
	assert.equal(live.requests.length, 3);
	const settled = live.requests[1]!;
	const continued = live.requests[2]!;
	// 点选的正文仍在当轮提问上，两条回执与当初发送逐字节一致，而不是换成“请重新读取”。
	assert.deepEqual(skillSections(continued), skillSections(settled));
	assertStablePrefix(settled, continued, '普通续聊');
	assert.doesNotMatch(text(continued), omitted);

	// 记录里只有标识、位置、范围与版本指纹：没有技能正文，也没有配套资料。
	// 第一个请求发出后记下点选的正文，读到回执后的那个请求补上两条回执；之后内容不变就不再写。
	const saved = await skillsOf(before.store, id);
	assert.equal(saved.length, 2, '每次有新交付的请求各记一次，之后不再写');
	assert.deepEqual(saved[0]!.selected, saved[1]!.selected);
	assert.deepEqual(saved[0]!.receipts, []);
	const record = saved[1]!;
	assert.equal(record.after, 4, '回执位置落在本轮已保存的消息范围内');
	assert.deepEqual(record.scope, []);
	assert.deepEqual(record.selected.map(({ anchor, items }) => [anchor, items.map(({ id, name, file, offset }) => [id, name, file, offset])]),
		[['', [[ids.outline, 'outline', 'SKILL.md', 0]]]]);
	assert.deepEqual(record.receipts.map(({ index, basis, item: { file, files } }) => [index, basis, file, files]),
		[[2, 'selected', 'example.md', undefined], [3, 'auto', 'SKILL.md', 'SKILL.md']], '点选技能的回执凭选择授权，自动读取的凭自动加载授权');
	assert.ok(record.receipts.every(({ item }) => /^[a-f0-9]{64}$/u.test(item.digest) && /^s_[\w-]{12}$/u.test(item.reference)));
	assert.doesNotMatch(JSON.stringify(saved), /先摘录引文|配套资料|例句内容|逐条核对引文|整理章节提纲/u, '不保存正文');
	await ask(before.sessions, id, '再继续。');
	assert.deepEqual(await skillsOf(before.store, id), saved, '没有新的正文交付就不新增记录');

	// 分叉后重启、直接重启：回放与重启前一致。
	const branch = await before.sessions.forkConversation(id, turn.taskId);
	const forked = scripted(['分支完成。']);
	const fork = open(app, forked.service);
	t.after(() => fork.sessions.dispose());
	await ask(fork.sessions, branch.id, '继续。');
	assert.equal(afterStatusCard(forked.requests[0]!, continued.messages.length), JSON.stringify(continued.messages.slice(1)), '分叉后重启续问');
	assert.deepEqual(skillSections(forked.requests[0]!), skillSections(settled));
	assert.deepEqual(await skillsOf(fork.store, branch.id), saved);
	const reopened = scripted(['第三轮完成。']);
	const after = open(app, reopened.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '再继续。');
	assertStablePrefix(live.requests[3]!, reopened.requests[0]!, '重启后续聊');
	assert.deepEqual(skillSections(reopened.requests[0]!), skillSections(settled));
	assert.deepEqual(await skillsOf(after.store, id), saved, '重启后内容不变不重复写');
});

void test('技能正文：同一任务里技能说明被改，原位置只说明已变化，不拿新版顶替', async t => {
	const { app, files, ids } = await vault(t);
	const live = scripted([
		async () => {
			// 第一个请求已经发出（点选的正文已入库）之后，技能说明被改写。
			await writeFile(files.skill, front + revised);
			return reply('', [read('outline', 'example.md')]);
		},
		(request) => {
			assert.match(skillSections(request)[0] ?? '', notice, '原位置只说明它已变化');
			assert.match(receipt(request, 'read-outline-example.md').content, receiptHead, '没改动的配套资料照常交付');
			return reply('第一轮完成。');
		},
		(request) => {
			assert.match(skillSections(request)[0] ?? '', notice, '下一轮仍在原位置说明它已变化');
			assert.match(receipt(request, 'read-outline-example.md').content, receiptHead);
			return reply('第二轮完成。');
		},
	]);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await askSkill(before.sessions, id, ids.outline);
	await ask(before.sessions, id, '继续。');
	assert.equal(live.requests.length, 3);
	for (const request of live.requests.slice(1)) assert.doesNotMatch(text(request), /先摘录引文|整理之后的新版说明/u);
	const saved = await skillsOf(before.store, id);
	assert.equal(saved.length, 2, '记录里仍是交付时的版本指纹，不因之后的改写重复写');
	assert.deepEqual(saved[0]!.selected, saved[1]!.selected);
});

void test('技能正文：内容改版、禁用、删除、换接收方或撤权后，失效的正文不再回放，也不补发新版', async t => {
	const { app, files, outlineDir, reviewDir, ids, restore } = await vault(t);
	const live = scripted(firstTurn);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const turn = await askSkill(before.sessions, id, ids.outline);
	const settled = live.requests[1]!;
	const saved = await skillsOf(before.store, id);
	/** 从第一轮结束处开一个分支、换一个进程续问，返回那次请求。 */
	const continueWith = async (options: Partial<RestartOptions>) => {
		const next = scripted(['分支完成。']);
		const runtime = open(app, next.service, options);
		t.after(() => runtime.sessions.dispose());
		const branch = await before.sessions.forkConversation(id, turn.taskId);
		await ask(runtime.sessions, branch.id, '继续。');
		assert.deepEqual(await skillsOf(runtime.store, branch.id), saved, '回放不新增记录');
		return next.requests[0]!;
	};
	const outlineIntact = (request: ModelRequest) => {
		assertSelected(skillSections(request)[0]);
		assert.match(receipt(request, 'read-outline-example.md').content, receiptHead);
	};
	const reviewIntact = (request: ModelRequest) => {
		assertReview(skillSections(request)[1]);
		assert.equal(skillSections(request).length, 2);
	};

	// 没有变化：全部原样回放。
	const same = await continueWith({});
	outlineIntact(same);
	reviewIntact(same);
	assert.equal(afterStatusCard(same, settled.messages.length), JSON.stringify(settled.messages.slice(1)), '与第一轮最后一次请求一致（它以回执结尾，没有临时提醒）');

	// 说明改版：点选的正文不再原样回放，原位置只留一句说明；旧正文与新版正文都不发送。没改的回执照常。
	await writeFile(files.skill, front + revised);
	const changed = await continueWith({});
	assert.match(skillSections(changed)[0] ?? '', notice);
	assert.match(receipt(changed, 'read-outline-example.md').content, receiptHead, '没有改动的配套资料照常回放');
	reviewIntact(changed);
	assert.doesNotMatch(text(changed), /先摘录引文|整理之后的新版说明/u);
	await restore();

	// 技能被禁用：点选的正文留一句说明，它的回执不再回放；另一项技能不受影响。
	const disabled = await continueWith({ settings: (settings) => { settings.skillSettings!.disabledIds = [ids.outline]; } });
	assert.match(skillSections(disabled)[0] ?? '', notice);
	assert.match(receipt(disabled, 'read-outline-example.md').content, omitted);
	assert.doesNotMatch(text(disabled), privateText);
	reviewIntact(disabled);

	// 换了模型接收方：旧位置的正文不回放给新的接收方，也不补发到别处。
	const rerouted = await continueWith({ settings: (settings) => { settings.model = 'another-model'; } });
	assert.match(skillSections(rerouted)[0] ?? '', notice);
	assert.match(receipt(rerouted, 'read-outline-example.md').content, omitted);
	assert.match(receipt(rerouted, 'read-review-SKILL.md').content, omitted);
	assert.doesNotMatch(text(rerouted), privateText);
	assert.doesNotMatch(text(rerouted), /逐条核对引文/u);

	// read_skill 工具被停用：凭自动加载交付的回执不再回放；凭用户点选交付的不受影响。
	const revoked = await continueWith({ prepare: denyReadSkill });
	outlineIntact(revoked);
	assert.match(receipt(revoked, 'read-review-SKILL.md').content, omitted);
	assert.doesNotMatch(text(revoked), /逐条核对引文/u);

	// 配套文件清单变了：读到的说明回执不再原样回放。
	await writeFile(join(reviewDir, 'template.md'), '新模板');
	const listed = await continueWith({});
	outlineIntact(listed);
	assert.match(receipt(listed, 'read-review-SKILL.md').content, omitted);
	await rm(join(reviewDir, 'template.md'));

	// 技能被删除。
	await rm(outlineDir, { recursive: true, force: true });
	const removed = await continueWith({});
	assert.match(skillSections(removed)[0] ?? '', notice);
	assert.match(receipt(removed, 'read-outline-example.md').content, omitted);
	assert.doesNotMatch(text(removed), privateText);
	reviewIntact(removed);
	await mkdir(join(outlineDir, 'agents'), { recursive: true });
	await restore();
});

void test('技能正文：中断续做沿用已交付的那一份；中断期间文件、配套清单或接收方变了都不顶替旧位置，内容不变不重复写', async t => {
	const { app, files, ids, reviewDir, restore } = await vault(t);
	const notDelivered = new RegExp(`${privateText.source}|逐条核对引文|never-delivered`, 'u');
	let running: { taskId: string; result: Promise<RunState> };
	const live = scripted([firstTurn[0]!, (request) => {
		// 第二个请求已经发出：点选的正文与回执都已入库。此时中断任务。
		assert.equal(skillSections(request).length, 2);
		before.sessions.pause(running.taskId);
		return reply('不应到达。');
	}]);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	running = before.sessions.submit({ conversationId: id, instruction: first, refs: [], skillMentions: [{ id: ids.outline, name: 'outline', start: 0, end: 8 }] }, {},
		undefined, { executionMode: 'full-access' });
	const paused = await running.result;
	assert.equal(paused.status, 'interrupted');
	const dispatched = live.requests[1]!;
	const interrupted = await skillsOf(before.store, id);
	assert.equal(interrupted.length, 2, '中断前真正发出的两次请求各已入库');
	/** 从中断点开一个分支续做；steps 是续做期间模型的应答，options 用来换接收方等。 */
	const resume = async (steps: Step[] = ['续做完成。'], options: Partial<Omit<RestartOptions, 'service'>> = {}) => {
		const branch = await before.sessions.forkConversation(id, paused.taskId);
		const resumed = scripted(steps);
		const runtime = open(app, resumed.service, options);
		t.after(() => runtime.sessions.dispose());
		const run = await runtime.sessions.resume(branch.id, paused.taskId).result;
		assert.equal(run.status, 'done', run.error);
		return { request: resumed.requests[0]!, requests: resumed.requests, records: await skillsOf(runtime.store, branch.id), runtime, branch };
	};

	// 文件没变：续做的首个请求与中断前逐字节一致，记录沿用同一份。
	const same = await resume();
	assert.equal(afterStatusCard(same.request, dispatched.messages.length), JSON.stringify(dispatched.messages.slice(1)), '续做的首个请求与中断前一致');
	assert.deepEqual(same.records, interrupted, '内容不变不重复写');

	// 中断期间说明被改写：续做时不把新版放进旧位置，旧正文也不出现；没改的回执照常。
	await writeFile(files.skill, front + revised);
	const changed = await resume();
	assert.match(skillSections(changed.request)[0] ?? '', notice);
	assert.doesNotMatch(text(changed.request), /先摘录引文|整理之后的新版说明/u);
	assert.match(receipt(changed.request, 'read-outline-example.md').content, receiptHead);
	assert.deepEqual(changed.records, interrupted, '说明改版不改变已交付的版本指纹，不重复写');
	await restore();

	// 中断期间配套资料被改写：回执位置只提示重新读取，不交付新版。记录仍是当初交付的那一份，不改写也不重复写。
	await writeFile(files.example, '中断期间改写的配套资料');
	const example = await resume();
	assert.match(receipt(example.request, 'read-outline-example.md').content, /^File content changed; please re-read\.$/u);
	assert.doesNotMatch(text(example.request), /中断期间改写的配套资料/u);
	assert.deepEqual(example.records, interrupted, '回执核对不过时不改写记录，也不重复写');
	await restore();

	// 中断期间技能目录里多了一个从未交付过的文件：旧回执按交付时的配套清单核对，不把新文件名补发进旧位置；
	// 点选的正文和另一条回执照常。记录同样不改写。
	await writeFile(join(reviewDir, 'never-delivered.md'), 'brand new');
	const listed = await resume();
	assert.doesNotMatch(text(listed.request), /never-delivered\.md|逐条核对引文/u, '配套清单已变：这条回执只留重新读取的提示');
	assert.match(receipt(listed.request, 'read-review-SKILL.md').content, /^Companion files have changed; please re-read\.$/u);
	assertSelected(skillSections(listed.request)[0]);
	assert.match(receipt(listed.request, 'read-outline-example.md').content, receiptHead);
	assert.deepEqual(listed.records, interrupted, '清单变化不改写已交付的记录');
	await rm(join(reviewDir, 'never-delivered.md'));

	// 续做时换了模型接收方：此前交付给原接收方的点选正文、自动读取的说明和配套资料都不再发送，
	// 旧位置留说明或省略提示；记录逐项保留原接收方，不改写。
	const rerouted = await resume(['续做完成。'], { prepare: (ctx) => { ctx.model = { ...ctx.model, model: 'another-model' }; } });
	assert.doesNotMatch(text(rerouted.request), notDelivered);
	assert.match(skillSections(rerouted.request)[0] ?? '', notice, '点选的正文在原位置留一句说明');
	assert.equal(receipt(rerouted.request, 'read-review-SKILL.md').content, omittedSkillContent, '自动读取的说明在原位置留省略提示');
	assert.equal(receipt(rerouted.request, 'read-outline-example.md').content, omittedSkillContent, '配套资料同样不再发送');
	assert.deepEqual(rerouted.records, interrupted, '换接收方不改写已交付的记录');

	// 换了接收方之后的新指令照常交付：模型重新读取，新回执正常带正文，旧位置仍是省略提示；
	// 新回执记下新接收方，之前的条目保留原接收方。
	const renewed = await resume([
		(request) => {
			assert.doesNotMatch(text(request), /逐条核对引文/u);
			return reply('', [read('review', 'SKILL.md')]);
		},
		'续做完成。',
	], { prepare: (ctx) => { ctx.model = { ...ctx.model, model: 'another-model' }; } });
	const renewedText = text(renewed.requests[1]!);
	assert.equal(renewedText.split('逐条核对引文').length - 1, 1, '新读取的说明照常交付，且只出现这一次');
	assert.equal((renewed.requests[1]!.messages.filter(({ content }) => content === omittedSkillContent)).length, 2, '旧位置仍是省略提示');
	const routes = renewed.records.at(-1)!;
	assert.equal(routes.receipts.length, 3, '新回执补进记录');
	assert.deepEqual(routes.receipts.map(({ route }) => route === routes.receipts[0]!.route), [true, true, false], '旧条目保留原接收方，新回执记下新接收方');
	assert.ok(routes.selected[0]!.route === routes.receipts[0]!.route, '点选的正文仍记着原接收方');
});

void test('技能正文：同一任务的后续步骤按原配套清单核对，目录里后来多出的文件不补进旧回执', async t => {
	const { app, ids, reviewDir } = await vault(t);
	const changed = 'Companion files have changed; please re-read.';
	const glob = (index: number): ToolCall => ({ id: `glob-${index}`, name: 'Glob', input: { pattern: `**/*.t${index}` } });
	const listing: ToolCall = { id: 'list-review', name: 'list_skills', input: { id: ids.review } };
	const listed = (request: ModelRequest) => receipt(request, 'list-review').content;
	/** 清单回执在这次请求里的位置：它之前的消息应当与上一个请求逐字节一致。 */
	const through = (request: ModelRequest) => request.messages.findIndex(({ toolCallId }) => toolCallId === 'list-review') + 1;
	/** 目录没变：review 的说明连同当时的配套清单、列清单的回执都原样交付或沿用。 */
	const intact = (request: ModelRequest, what: string) => {
		assert.doesNotMatch(text(request), /never-delivered\.md/u, what);
		assertSelected(skillSections(request)[0]);
		assertReview(skillSections(request)[1]);
		assert.equal(listed(request), 'SKILL.md', `${what}：清单回执是交付时的那一份`);
	};
	/** 目录多出文件之后：新文件名不出现在任何位置；点选的正文与没改的回执照常。 */
	const stale = (request: ModelRequest, what: string) => {
		assert.doesNotMatch(text(request), /never-delivered\.md|逐条核对引文/u, what);
		assertSelected(skillSections(request)[0]);
		assert.match(receipt(request, 'read-outline-example.md').content, receiptHead);
	};
	const live = scripted([
		(request) => {
			assertSelected(skillSections(request)[0]);
			return reply('', [read('outline', 'example.md'), read('review', 'SKILL.md'), listing]);
		},
		// 第二个请求已经发出（review 的说明与它当时的配套文件清单都已交付）。目录没变：同一任务的后续步骤原样沿用。
		(request) => {
			intact(request, '目录没变时的后续步骤');
			const previous = live.requests[1]!;
			assert.equal(through(request), previous.messages.length, '这次请求以清单回执结尾');
			assert.equal(JSON.stringify(request.messages.slice(0, through(previous))), JSON.stringify(previous.messages), '之后的步骤在此之前逐字节一致');
			return reply('', [glob(1)]);
		},
		// 目录里多出一个从未交付过的文件之后：旧回执与旧清单都按交付时的那份核对，只提示重新读取，不把新文件名补进去。
		async () => {
			await writeFile(join(reviewDir, 'never-delivered.md'), 'brand new');
			return reply('', [glob(2)]);
		},
		(request) => {
			stale(request, '同一任务的后续步骤');
			assert.equal(receipt(request, 'read-review-SKILL.md').content, changed);
			assert.equal(listed(request), changed);
			return reply('第一轮完成。');
		},
		// 下一轮进入历史：两条回执按同一份记录核对，都留省略提示，不出现新文件名。
		(request) => {
			stale(request, '进入历史之后');
			assert.equal(receipt(request, 'read-review-SKILL.md').content, omittedSkillContent);
			assert.equal(listed(request), omittedSkillContent);
			return reply('第二轮完成。');
		},
	]);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const turn = await askSkill(before.sessions, id, ids.outline);
	await ask(before.sessions, id, '继续。');
	assert.equal(live.requests.length, 5);
	const saved = await skillsOf(before.store, id);
	assert.deepEqual(saved[1]!.receipts[1]!.item.files, 'SKILL.md', '记录里是交付时的配套清单');
	assert.deepEqual(saved[1]!.listings.map(({ index, basis, id: skill, files }) => [index, basis, skill, files]),
		[[saved[1]!.receipts[1]!.index + 1, 'auto', ids.review, 'SKILL.md']], '清单回执同样只记位置、授权依据、接收方与清单本身');
	assert.equal(saved.length, 2, '清单核对不过不改写记录，也不重复写');
	assert.doesNotMatch(JSON.stringify(saved), /逐条核对引文|先摘录引文/u, '清单记录里没有技能正文');

	// 目录恢复之后重启续聊：说明回执与清单回执都按记录原样回到原位置，不新增记录。
	await rm(join(reviewDir, 'never-delivered.md'));
	const reopened = scripted(['第三轮完成。']);
	const after = open(app, reopened.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '再继续。');
	intact(reopened.requests[0]!, '重启后续聊');
	assert.deepEqual(await skillsOf(after.store, id), saved, '回放不新增记录');

	// 换了模型接收方：清单回执与正文回执一样不回放给新的接收方。
	const branch = await before.sessions.forkConversation(id, turn.taskId);
	const rerouted = scripted(['分支完成。']);
	const other = open(app, rerouted.service, { prepare: (ctx) => { ctx.model = { ...ctx.model, model: 'another-model' }; } });
	t.after(() => other.sessions.dispose());
	await ask(other.sessions, branch.id, '继续。');
	assert.equal(listed(rerouted.requests[0]!), omittedSkillContent);
	assert.equal(receipt(rerouted.requests[0]!, 'read-review-SKILL.md').content, omittedSkillContent);
});

void test('技能正文：只调用 list_skills 列配套文件清单也会记录下来，目录不变时照常回放，后来多出文件时不补发', async t => {
	const { app, ids, reviewDir } = await vault(t);
	const listing: ToolCall = { id: 'list-review', name: 'list_skills', input: { id: ids.review } };
	const glob = (index: number): ToolCall => ({ id: `glob-${index}`, name: 'Glob', input: { pattern: `**/*.g${index}` } });
	const changed = 'Companion files have changed; please re-read.';
	// 第一段：没有用户点选、也不调用 read_skill，只调用一次 list_skills 列出配套文件。目录不变时同一任务的后续步骤与下一轮都照常回放。
	const unchanged = scripted([
		reply('', [listing]),
		(request) => {
			assert.equal(receipt(request, 'list-review').content, 'SKILL.md', '首次交付的是当时的配套清单');
			return reply('', [glob(0)]);
		},
		(request) => {
			assert.equal(receipt(request, 'list-review').content, 'SKILL.md', '同一任务的后续步骤照常沿用');
			return reply('第一轮完成。');
		},
		(request) => {
			assert.equal(receipt(request, 'list-review').content, 'SKILL.md', '下一轮照常回放记录里的清单');
			return reply('第二轮完成。');
		},
	]);
	const first = open(app, unchanged.service);
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '请先列出可以使用的技能资料。');
	const saved = await skillsOf(first.store, id);
	assert.equal(saved.length, 1, '只交付配套文件清单也记一次');
	assert.deepEqual(saved[0]!.selected, []);
	assert.deepEqual(saved[0]!.receipts, []);
	assert.deepEqual(saved[0]!.listings.map(({ index, basis, id: skill, files }) => [index, basis, skill, files]),
		[[2, 'auto', ids.review, 'SKILL.md']]);
	await ask(first.sessions, id, '继续。');
	assert.equal(unchanged.requests.length, 4);
	assert.deepEqual(await skillsOf(first.store, id), saved, '回放不新增记录');

	// 第二段：同样只调用 list_skills；第二次请求交付 SKILL.md 之后目录里多出从未交付过的文件，再调用一次 Glob。
	// 同一任务的后续步骤只提示配套清单已变化，下一轮进入历史后留省略提示，都不补发新文件名，也不改写记录。
	const changedSteps = scripted([
		reply('', [listing]),
		async (request) => {
			assert.equal(receipt(request, 'list-review').content, 'SKILL.md', '首次交付的是当时的配套清单');
			await writeFile(join(reviewDir, 'never-delivered.md'), 'brand new');
			return reply('', [glob(1)]);
		},
		(request) => {
			assert.equal(receipt(request, 'list-review').content, changed, '同一任务的后续步骤不补发新文件名');
			assert.doesNotMatch(text(request), /never-delivered\.md/u);
			return reply('第三轮完成。');
		},
		(request) => {
			assert.equal(receipt(request, 'list-review').content, omittedSkillContent, '进入历史后按记录核对，不补发');
			assert.doesNotMatch(text(request), /never-delivered\.md/u);
			return reply('第四轮完成。');
		},
	]);
	const second = open(app, changedSteps.service);
	t.after(() => second.sessions.dispose());
	const other = await second.sessions.createConversation();
	await ask(second.sessions, other, '请先列出可以使用的技能资料。');
	const recorded = await skillsOf(second.store, other);
	assert.equal(recorded.length, 1, '只交付配套文件清单也记一次');
	assert.deepEqual(recorded[0]!.listings.map(({ files }) => files), ['SKILL.md'], '记录里是交付时的配套清单');
	await ask(second.sessions, other, '继续。');
	assert.equal(changedSteps.requests.length, 4);
	assert.deepEqual(await skillsOf(second.store, other), recorded, '清单变化后不改写已交付的记录');
});

void test('技能目录收紧预算后重开不把已合法回放的条目算作省略，新增一项只提示真正未交付数量', async t => {
	const { app, cwd } = await vault(t);
	const writeShort = async (name: string, description: string) => {
		const dir = join(cwd, '.agents', 'skills', name);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n短技能正文。`);
	};
	for (let index = 1; index <= 6; index++) await writeShort(`short-${index}`, `短说明${index}`);

	const firstLive = scripted(['首轮完成。']);
	const first = open(app, firstLive.service, { settings: settings => { settings.skillSettings!.catalogBudgetMaxTokens = 10_000; } });
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '整理资料。');
	const initialLines = catalogLines(firstLive.requests[0]!);
	assert.equal(initialLines.length, 15, '首轮预算足够时 15 个自动技能全部交付');
	assert.equal(omittedNotice(firstLive.requests[0]!), '', '首轮没有省略提示');

	// 重开并大幅收紧预算：旧目录仍按已授权、版本一致的记录合法回放，不能再把渲染器省略数当成未交付数量。
	const tightLive = scripted(['收紧后完成。']);
	const tight = open(app, tightLive.service, { settings: settings => { settings.skillSettings!.catalogBudgetMaxTokens = 1; } });
	t.after(() => tight.sessions.dispose());
	await ask(tight.sessions, id, '继续。');
	assert.deepEqual(catalogLines(tightLive.requests[0]!), initialLines, '收紧预算后旧开场仍原样回放 15 个技能');
	assert.equal(omittedNotice(tightLive.requests[0]!), '', '已回放的 15 个不应被报成省略');

	// 再重开前新增一个技能：旧 15 个照常回放，只省略这个新增项。
	await writeShort('short-new', '新增短说明');
	const addedLive = scripted(['新增后完成。']);
	const added = open(app, addedLive.service, { settings: settings => { settings.skillSettings!.catalogBudgetMaxTokens = 1; } });
	t.after(() => added.sessions.dispose());
	await ask(added.sessions, id, '再继续。');
	const addedRequest = addedLive.requests[0]!;
	assert.deepEqual(catalogLines(addedRequest), initialLines, '新增项不挤掉旧开场回放');
	assert.match(omittedNotice(addedRequest), /^Skill catalog omitted 1 skill\(s\) /u, '只提示新增且未交付的 1 项');
	assert.doesNotMatch(omittedNotice(addedRequest), /omitted (?:15|16)\b/u);
	const notice = omittedNotice(addedRequest);
	const declared = toolNamesOf(addedRequest);
	if (declared.includes('list_skills')) assert.match(notice, /Use list_skills/u);
	else {
		assert.doesNotMatch(notice, /Use list_skills/u, '未在本轮声明的 list_skills 不直接推荐');
		if (declared.includes('search_tools')) assert.match(notice, /use search_tools first to load list_skills/iu, '可搜索且能提供时提示先搜索加载');
		else assert.doesNotMatch(notice, /list_skills|search_tools/u, '无法搜索时只报省略数量');
	}

	// 本轮无权调用 list_skills 时，即使搜索工具存在也只报省略数量，不推荐无法提供结果的技能列表。
	const deniedLive = scripted(['受限完成。']);
	const denied = open(app, deniedLive.service, {
		settings: settings => { settings.skillSettings!.catalogBudgetMaxTokens = 1; },
		prepare(ctx) {
			const policy = ctx.permissions;
			ctx.permissions = { ...policy, get executionMode() { return policy.executionMode; },
				canCallTool: (tool) => tool.name !== 'list_skills' && policy.canCallTool(tool) };
		},
	});
	t.after(() => denied.sessions.dispose());
	await ask(denied.sessions, id, '再继续。');
	const deniedNotice = omittedNotice(deniedLive.requests[0]!);
	assert.match(deniedNotice, /^Skill catalog omitted 1 skill\(s\) /u);
	assert.doesNotMatch(deniedNotice, /list_skills|search_tools/u, '无权限时不推荐技能列表工具或搜索加载');
});
