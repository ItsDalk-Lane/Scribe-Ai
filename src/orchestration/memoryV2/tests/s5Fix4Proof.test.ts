import { parseSkillFile } from '../../../skills/library/skillFormat';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, R, BELIEF, harness3, makeService, ordinaryMessages, payloadOf, type Fix3Harness } from './s5Fix3Harness';
import { task, json, result, rows } from './s5Fix3CoreHelpers';
import { seedOldTask } from './s5Fix2Harness';
import { DREAM_SYSTEM_PROMPT, type BackgroundCard, type BackgroundEvidence } from '../backgroundContract';

for (const variant of ['annual','archive','unsupported-limit','wrong-count','reversed','changed-condition','ambiguous','one-off-prefix']) {
	void test('S5-FIX4-C 逐项核对自述、操作及完整结果 ' + variant,async t => {
		const archive = ['archive','unsupported-limit','reversed'].includes(variant);
		const user = variant==='annual'?'今天正式完成年度移交。': variant==='one-off-prefix'?'明天的格式如下。'+BELIEF.quote :archive?'请按清单归档。':'请运行 npm test。';
		const messages = ordinaryMessages(user);
		if (archive) {
			messages[1]!.toolCalls![0]!.input = {command:'批量归档'};
			messages[2]!.content = '批量归档前校验清单，发现缺页，补齐后复验通过。';
		}
		if (variant==='ambiguous') messages.splice(2,0,{...messages[1]!,toolCalls:[{name:'Bash',id:'call-1',input:{command:'npm run build'}}]});
		if (variant==='wrong-count') messages[2]!.content = '19 tests passed';
		const candidate = variant==='annual'?{...BELIEF,kind:'event',subject:'年度移交',topic:'移交完成',summary:'用户报告已完成年度移交。',when:'',quote:user}
			:variant==='one-off-prefix'?BELIEF:archive?{...BELIEF,kind:'method',subject:'归档流程',topic:'清单核验',summary:'归档前先校验清单。',when:'批量归档',
				refs:['V1'],quote:'',steps:variant==='reversed'?['复验','校验清单']:['校验清单','补齐缺页','复验'],result:'复验通过。',limit:variant==='unsupported-limit'?'网络断开后需要重新登录。':'仅验证了缺页情形。'}
			:{...BELIEF,kind:'method',subject:'测试',topic:'测试',summary:'npm test 验证 9 tests passed。',when:variant==='changed-condition'?'签字后':'验证测试',
				refs:['V1'],quote:'',steps:['npm test'],result:'9 tests passed'};
		const h = await harness3(t,{send:async req=>{await req.onDispatch!(ADDRESS,0);return json({candidates:[candidate]});}});
		await task(h,'sample',user,messages);
		const active = await h.service.listRecords(h.ctx,{status:'active'});
		assert.equal(active.length,variant==='annual'||variant==='archive'?1:0);
		if (variant==='annual') {
			assert.equal(active[0]!.evidenceKind,'unverified');
			assert.equal(active[0]!.summary,candidate.summary);
		}
		if (variant==='archive') assert.equal(active[0]!.evidenceKind,'verified');
	});
}

async function pair(h:Fix3Harness) {
	for (const id of ['one','two']) {
		await seedOldTask(h,id,'task-'+id,'请执行例行测试 '+id);
		const src = await h.service.createSource(h.ctx,{kind:'receipt',conversationId:id,taskId:'task-'+id,callId:'call-1'});
		const saved = await h.service.createRecord(h.ctx,{scopeType:'workspace',kind:'experience',conditions:'验证测试',subject:'测试',
			summary:id==='one'?'运行 npm test，9 tests passed。':'执行 npm test，9 tests passed。',evidenceKind:'verified',sourceIds:[src.id]});
		assert.equal(saved.record.status,'active');
	}
}

for (const mode of ['off','unproven','withdraw','decline','accept','parse-draft','revoked-source','off-before-review']) void test('S5-FIX4-E 技能单独授权与人工审核 '+mode,async t=>{
	let enabled = mode !== 'off', reviews = 0, approved = 0, attempts = 0;
	const h = await harness3(t,{consolidate:true});
	await pair(h);
	await h.service.dispose();
	h.service = makeService(t,h.vault,{conversations:h.raw,authorizeSource:()=>({allowed:true}),background:{
		resolveConsolidateReceiver:()=>R,skillsEnabled:()=>enabled,idleDelayMs:60000,
		resolveSkillPort:()=>({
			list:async()=>[],read:async()=>undefined,destinations:()=>[],validateDestination:async()=>{},
			reviewAndSave:async request=>{
				reviews++;
				if (mode==='decline') return {saved:false};
				if (mode==='withdraw') enabled = false;
				if (mode==='parse-draft') assert.equal(parseSkillFile(request.content,request.name).frontmatter.name,request.name);
				if (mode==='revoked-source') {
					const [r] = await h.service.listRecords(h.ctx,{status:'active'});
					await h.service.blockSource(h.ctx,{sourceIds:r!.sourceIds,reason:'withdrawn'});
				}
				await request.validateBeforeSave?.({content:request.content,destination:request.destination});
				approved++;
				return {saved:true,content:request.content};
			},
		}),
		send:async req=>{
			await req.onDispatch!(ADDRESS,0);
			if (req.system !== DREAM_SYSTEM_PROMPT) return result(req);
			attempts++;
			if (mode==='off-before-review') enabled = false;
			const {items,evidence} = payloadOf(req) as {items:BackgroundCard[];evidence:BackgroundEvidence[]};
			return json({proposals:[{type:'skill',ids:items.map(i=>i.id),refs:evidence.map(e=>e.id),when:'验证测试',
				text:mode==='unproven'?'使用备份服务器恢复财务档案。':'执行 npm test，9 tests passed。'}]});
		},
	}});
	await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace'});
	await h.service.backgroundDrain();
	const jobs = await h.service.backgroundListJobs(h.ctx);
	t.diagnostic(JSON.stringify({jobs:jobs.map(j=>[j.kind,j.status,j.error]),attempts,reviews,approved}));
	const count = (await rows(h,"SELECT id FROM derived_items WHERE kind='consolidation-skill' AND status='valid'")).length;
	const saved = ['accept','parse-draft'].includes(mode) ? 1 : 0;
	assert.deepEqual([attempts,reviews,approved,count],[1,['off','unproven','off-before-review'].includes(mode)?0:1,saved,saved]);
});
