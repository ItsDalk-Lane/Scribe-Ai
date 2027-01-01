import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, BELIEF, harness3, ordinaryMessages, payloadOf, type Fix3Harness } from './s5Fix3Harness';
import { seedOldTask } from './s5Fix2Harness';
import { task, json, result, rows } from './s5Fix3CoreHelpers';
import { DREAM_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT, type BackgroundCard, type BackgroundEvidence } from '../backgroundContract';

async function experience(h:Fix3Harness, id:string, different=false, subject='验证'+id) {
	const messages = ordinaryMessages('请运行第' + id + '组测试。');
	if (different) {
		messages[1]!.toolCalls![0]!.input = {command:'npm run build'};
		messages[2]!.content = 'build complete';
	}
	await seedOldTask(h,id,'task-' + id,messages[0]!.content,{messages});
	const source = await h.service.createSource(h.ctx,{ kind:'receipt',conversationId:id,taskId:'task-' + id,callId:'call-1' });
	const { record } = await h.service.createRecord(h.ctx,{ scopeType:'workspace', subject, topic:'自动化',
		summary:different ? 'npm run build 验证 build complete。' : id === 'a' ? 'npm test 验证 9 tests passed。' : '执行 npm test，9 tests passed。',
		kind:'experience', conditions:different?'构建':'验证测试', sourceIds:[source.id], evidenceKind:'verified' });
	assert.deepEqual([record.status,record.verification,record.evidenceKind],['active','ok','verified']);
}

for (const mode of ['method','pattern','condition','wrong-result','unrelated','different','outside','skill','valid','valid-pattern','duplicate']) {
	void test('S5-FIX4-E 独立任务调用、回执与整理建议 ' + mode, async t => {
		let packets = 0;
		let verified = 0;
		const h = await harness3(t,{consolidate:true,send:async req => {
			await req.onDispatch!(ADDRESS,0);
			if (req.system !== DREAM_SYSTEM_PROMPT) return result(req);
			packets++;
			const {items,evidence} = payloadOf(req) as {items:BackgroundCard[];evidence:BackgroundEvidence[]};
			verified = evidence.filter(e => e.kind === 'verified').length;
			const ids = items.map(i => i.id), refs = evidence.map(e => e.id);
			if (mode === 'outside') refs[0] = 'V999';
			const proposal = {
				type:mode.includes('pattern')?'pattern':mode === 'skill'?'skill':'method', ids, refs,
				text:['method','pattern','unrelated'].includes(mode)?'使用备份服务器恢复全部财务档案。'
					: mode === 'wrong-result'?'执行 npm test，42 tests passed。':'执行 npm test，9 tests passed。',
				when:['method','pattern','condition'].includes(mode)?'月底结账时':'验证测试',
			};
			return json({proposals:mode === 'duplicate'?[proposal,{...proposal,ids:ids.slice().reverse(),refs:refs.slice().reverse()}]:[proposal]});
		}});
		await experience(h,'a');
		await experience(h,'b',mode === 'different');
		await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace'});
		await h.service.backgroundDrain();
		assert.deepEqual([packets,verified],[1,2]);
		const derived = await rows(h,"SELECT kind,content FROM derived_items WHERE kind LIKE 'consolidation-%' AND status='valid'");
		assert.equal(derived.length,mode.startsWith('valid') || mode === 'duplicate' ? 1:0);
		if (derived.length) {
			assert.equal(derived[0]?.kind,mode === 'valid-pattern'?'consolidation-pattern':'consolidation-method');
			assert.equal((JSON.parse(String(derived[0]?.content)) as {refs:string[]}).refs.length,2);
		}
	});
}

void test('S5-FIX4-D 递增时钟下同一版本集只生成一份有效建议',async t => {
	let now = Date.parse('2026-06-03T10:00:00Z');
	const h = await harness3(t,{now:()=>++now,consolidate:true,send:async req => {
		await req.onDispatch!(ADDRESS,0);
		if (req.system !== DREAM_SYSTEM_PROMPT) return result(req);
		const {items,evidence} = payloadOf(req) as {items:BackgroundCard[];evidence:BackgroundEvidence[]};
		return json({proposals:[{type:'pattern',ids:items.map(i => i.id),refs:evidence.map(e => e.id),text:'两次任务都确认了周报顺序。',when:'周报'}]});
	}});
	await task(h,'first',BELIEF.quote);
	await task(h,'second','以后外发周报只列风险。');
	await h.service.backgroundDrain();
	await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace'});
	await h.service.backgroundDrain();
	const proposals = await rows(h,"SELECT id FROM derived_items WHERE kind='consolidation-pattern' AND status='valid'");
	assert.deepEqual([proposals.length,h.dispatches,h.calls.filter(r=>r.system===DREAM_SYSTEM_PROMPT).length,h.calls.filter(r=>r.system===WIKI_SYSTEM_PROMPT).length],[1,5,1,1]);
});

for (const stage of ['dream','wiki']) for (const moment of ['dispatch','commit']) {
	void test('S5-FIX4-D 基础集合新增成员 ' + stage + ' ' + moment,async t => {
		const system = stage === 'dream'?DREAM_SYSTEM_PROMPT:WIKI_SYSTEM_PROMPT;
		let changed = false, count = 0;
		const add = async (h:Fix3Harness) => {
			await h.service.createRecord(h.ctx,{scopeType:'workspace',summary:'补充独立任务。',subject:'自动化',topic:'自动化'});
			changed = true;
		};
		const h = await harness3(t,{consolidate:true,send:async (req,self) => {
			await req.onDispatch!(ADDRESS,0);
			if (req.system !== system) return result(req);
			count++;
			if (moment === 'commit') await add(self);
			if (stage === 'wiki') return result(req);
			const {items,evidence} = payloadOf(req) as {items:BackgroundCard[];evidence:BackgroundEvidence[]};
			return json({proposals:[{type:'method',ids:items.map(i=>i.id),refs:evidence.map(e=>e.id),text:'执行 npm test，9 tests passed。',when:'验证测试'}]});
		}});
		await experience(h,'a',false,'自动化');
		await experience(h,'b',false,'自动化');
		if (moment === 'dispatch') h.gate = async (req,self) => { if (req.system === system) await add(self); };
		await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace',topic:'自动化'});
		await h.service.backgroundDrain();
		assert.equal(changed,true);
		const valid = await rows(h,"SELECT id FROM derived_items WHERE kind=? AND status='valid'",stage==='dream'?'consolidation-method':'wiki');
		assert.deepEqual([count,valid.length],[moment === 'commit'?1:0,0]);
	});
}
