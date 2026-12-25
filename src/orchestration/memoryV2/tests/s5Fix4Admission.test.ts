import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, BELIEF, CHAT, harness3, ordinaryMessages, type Fix3Harness } from './s5Fix3Harness';
import { task, json, sent, rows } from './s5Fix3CoreHelpers';

async function recall(h: Fix3Harness, instruction = '帮我起草这周的周报。') {
	const ctx = { ...h.ctx, conversationId: 'third', taskId: 'third-query', targetVersion: 'other-version', recipient: CHAT };
	const grant = await h.service.captureGrant(ctx, { request: { conversationId: 'third', instruction, refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: CHAT, workspace: h.ctx.workspace, taskId: 'third-query', targetVersion: 'other-version' });
	return (await h.service.quickPrepare(ctx, { instruction, grant })).recallCards;
}

for (const subject of ['', '周报']) for (const opposite of [false, true]) {
	void test('S5-FIX4-B 手工规则和跨会话召回 ' + (subject || '无对象') + (opposite ? '相反' : '相同'), async t => {
		const h = await harness3(t, { send: sent });
		const {record: written} = await h.service.createRecord({ ...h.ctx, conversationId: 'first' }, {
			summary: BELIEF.summary, conditions: '周报', scopeType: 'workspace', ...(subject ? { subject } : {}),
		});
		assert.equal(written.manualLocked, true);
		await task(h, 'second', opposite ? '以后周报只列进展。' : BELIEF.quote);
		const cards = await recall(h);
		const current = await h.service.getRecord(h.ctx, written.id);
		const all = await rows(h, 'SELECT status FROM records');
		assert.equal(h.dispatches, 1);
		assert.deepEqual([current?.status,current?.version,current?.summary,current?.manualLocked], ['active',1,BELIEF.summary,true]);
		assert.deepEqual([all.map(x => x.status).sort(), cards.map(c => [c.recordId === written.id, c.version])],
			[opposite ? ['active','conflict'] : ['active'], [[true,1]]]);
	});
}

void test('S5-FIX4-B 无关手写规则不阻止独立偏好', async t => {
	const h = await harness3(t, { send: sent });
	await h.service.createRecord(h.ctx, { summary: '项目归档前核验清单。', conditions: '项目归档', scopeType: 'workspace' });
	await task(h);
	assert.equal((await h.service.listRecords(h.ctx, {status:'active'})).length, 2);
	assert.equal((await recall(h)).length, 1);
});

const inventedEvent = { kind:'event', refs:['V1'], quote:'', summary:'周报已归档并已通知所有客户。', when:'', result:'9 tests passed' };
const toolEvent = { kind:'event', subject:'测试', topic:'测试', refs:['V1'], quote:'', summary:'运行 npm test，9 tests passed。', when:'', result:'9 tests passed' };
const reported = '我已完成本周周报的归档。';
const probes: [string,string,Partial<Omit<typeof BELIEF,'steps'>> & {steps?:string[]},boolean, string?][] = [
	['今天','今天这份' + BELIEF.summary,{quote:BELIEF.summary},false],
	['版次','这一版' + BELIEF.summary,{quote:BELIEF.summary},false],
	['仅限一次','仅供这轮演示使用，' + BELIEF.summary,{quote:BELIEF.summary},false],
	['询问',BELIEF.summary + '你觉得这种写法合适吗？',{quote:BELIEF.summary},false],
	['假设','假如' + BELIEF.summary + '会怎样？',{quote:BELIEF.summary},false],
	['翻译','请把这句翻成英语：‘' + BELIEF.quote + '’',{},false],
	['第三方','同事给我的要求是：‘' + BELIEF.quote + '’请帮我写一封回复。',{},false],
	['摘录','节选如下：\n「' + BELIEF.quote + '」',{},false],
	['无依据行动','以后周报先列风险。',{quote:'以后周报先列风险。', summary:'周报须先由财务总监审批。'},false],
	['无依据条件',BELIEF.quote,{when:'报送客户且经过法务签字后'},false],
	['无依据对象',BELIEF.quote,{subject:'海外审计部门'},false],
	['条件截短','只有完成评审之后，' + BELIEF.summary,{quote:BELIEF.summary},false],
	['经历复用结果','运行 npm test。',inventedEvent,false],
	['经历无结果','运行 npm test。',{...inventedEvent,result:''},false],
	['长期偏好',BELIEF.quote,{},true],
	['用户自述',reported,{kind:'event',quote:reported,summary:reported,when:''},true,'本周周报归档情况如何？'],
	['实际工具','运行 npm test。',toolEvent,true,'如何运行 npm test 得到 9 tests passed？'],
	['工具经验','运行 npm test。',{...toolEvent,kind:'method',steps:['npm test'],when:'验证测试'},true,'如何验证测试运行 npm test 得到 9 tests passed？'],
	['经验正确条件','运行 npm test。',{...toolEvent,kind:'method',summary:'npm test 验证 9 tests passed。',steps:['npm test'],when:'验证测试'},true,'如何验证测试运行 npm test 得到 9 tests passed？'],
	['经验等回执错误条件','运行 npm test。',{...toolEvent,kind:'method',summary:'npm test 验证 9 tests passed。',steps:['npm test'],when:'月底结账时'},false,'如何验证测试运行 npm test 得到 9 tests passed？'],
	['事实遗漏否定','以后不要写周报先列风险，再列进展。',{quote:BELIEF.summary},false],
	['自述变更动作',reported,{kind:'event',quote:reported,summary:'已将周报同步给合作方。',when:''},false],
	['推测长期','不确定以后要不要这样：'+BELIEF.quote,{},false],
	['未说明长期','请帮我写一份周报先列风险，再列进展。',{quote:BELIEF.summary},false],
	['经验虚构条件','运行 npm test。',{...toolEvent,kind:'method',steps:['npm test'],when:'月底结账时'},false,'如何验证测试运行 npm test 得到 9 tests passed？'],
];
for (const [name, instruction, patch, valid, ask] of probes) void test('S5-FIX4-C 真实提交及另一会话授权召回 ' + name, async t => {
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		return json({candidates:[{ ...BELIEF,...patch }]});
	} });
	await task(h,'source',instruction,ordinaryMessages(instruction));
	const cards = await recall(h, ask);
	const records = await h.service.listRecords(h.ctx,{ status:'active' });
	// 明示仅供本轮的原文在材料入口即被排除，连提取也不得派发。
	assert.equal(h.dispatches, name === '仅限一次' ? 0 : 1);
	const job = (await h.service.backgroundListJobs(h.ctx)).find(j => j.kind === 'extract');
	assert.notEqual(job?.error,'invalid-output');
	assert.deepEqual([records.length, cards.length], valid ? [1,1] : [0,0]);
	if (valid) assert.deepEqual([cards[0]?.recordId,records[0]?.summary],[records[0]?.id,patch.summary ?? BELIEF.summary]);
});

for (const field of ['summary','topic','duplicate']) void test('S5-FIX4-B 保护仅有正文、主题或无条件的手写规则 ' + field,async t => {
	const h = await harness3(t,{send:sent});
	const {record} = await h.service.createRecord(h.ctx,{summary:BELIEF.summary,scopeType:'workspace',...(field==='topic'?{topic:'周报'}:{})});
	await task(h,'second',field==='duplicate'?BELIEF.quote:'以后周报只列进展。');
	const cards = await recall(h);
	assert.deepEqual(cards.map(c=>c.recordId===record.id),[true]);
	const statuses = (await rows(h,'SELECT status FROM records')).map(r=>r.status).sort();
	assert.deepEqual(statuses,field==='duplicate'?['active']:['active','conflict']);
});
