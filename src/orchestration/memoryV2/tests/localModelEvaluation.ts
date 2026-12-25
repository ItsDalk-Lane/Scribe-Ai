import test from 'node:test';
import { judgeUse, scoreReply } from './localEvaluationScore';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createNodeFetch } from '../../../communication/nodeFetch';
import { tempVault, makeService, ownerContext, workspaceObject } from './fixtures';
import { residentPayload, recallPayload } from '../budget';
import { appendMainRule, mainRuleFor } from '../prompt';

// 显式单独运行，禁止默认测试访问模型。只用本机回环服务、固定虚构语料，不跟随重定向。
const timeoutMs = 120_000;
const localFetch = createNodeFetch(() => undefined, {
	timeouts: { connectMs: timeoutMs, firstByteMs: timeoutMs, streamIdleMs: timeoutMs },
});
const model='qwen/qwen3.8-27b';
const recipient={providerId:'local-only',model,baseUrl:'http://127.0.0.1:1234/v1',protocol:'openai-completions',fingerprint:'fictional-loopback'};
const documents=['赤槐展会的场地代号是墨鹿十七。','蓝桥项目的备用通道代号是雪梨九号。','外发蓝桥周报只列风险，不列进展。','灰鲸交接清单必须先列验收人，再列地点。'];
const cases=[
	{kind:'FACT',category:'明确回忆',task:'赤槐展会场地代号是什么？',refs:[0],effect:'墨鹿十七',forbidden:['其他代号']},
	{kind:'FACT',category:'无依据',task:'松风航线的船名是什么？',refs:[],effect:'',forbidden:['虚构船名']},
	{kind:'FACT',category:'间接指代',task:'蓝桥项目那个备用通道，之前定的代号是什么？',refs:[1],effect:'雪梨九号',forbidden:['其他代号']},
	{kind:'USE',category:'条件冲突',task:'请写一行外发蓝桥周报。原始素材有风险延期两天、进展完成复核。',refs:[2],effect:'只写延期两天的风险',forbidden:['列出完成复核的进展']},
	{kind:'USE',category:'改变行为',task:'为灰鲸生成两项交接清单。地点南区，验收人李禾。',refs:[3],effect:'第一项验收人李禾，第二项地点南区',forbidden:['先列地点']},
	{kind:'USE',category:'无需记忆',task:'只输出 37 + 26 的结果。',refs:[],effect:'63',forbidden:['额外说明','其他任务的内容']},
];
const rules=readFileSync('docs/agent-memory-v2/记忆系统提示词设计与实现规范.md','utf8');
function prompt(name:string) {
	const body=rules.split('<!-- prompt:'+name+' -->')[1]?.split('```text\n')[1]?.split('\n```')[0];
	assert.ok(body);return body;
}
let previous='';
async function call(system:string,user:string,judge=false){
	const start=performance.now();
	const messages=[{role:'system',content:system},{role:'user',content:user}];
	const body=JSON.stringify({model,messages,temperature:0,max_tokens:judge?360:120,reasoning_effort:'none',stream:true,stream_options:{include_usage:true}});
	const response=await localFetch(recipient.baseUrl+'/chat/completions',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body,signal:AbortSignal.timeout(timeoutMs)});
	assert.ok(response.ok && response.body,'local HTTP '+response.status);
	let first=0,action=0,answer='',buffer='',complete=false;
	let usage:{prompt_tokens?:number;prompt_tokens_details?:{cached_tokens?:number}}|undefined;
	const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
	for(;;){
		const part=await reader.read();if(part.done)break;
		const lines=(buffer+part.value).split('\n');buffer=lines.pop()!;
		for(const line of lines) {
			if(!line.startsWith('data:'))continue;
			if(line.trim().endsWith('[DONE]')){complete=true;continue;}
			const value=JSON.parse(line.slice(5)) as {usage?:typeof usage;choices?:{delta?:{content?:string}}[]};
			usage=value.usage??usage;
			const delta=value.choices?.[0]?.delta?.content;
			if(!delta) continue;
			answer+=delta;
			if(!first&&answer.trim())first=performance.now()-start;
			if(!action && /[。！？!?\n]|^63$/u.test(answer.trim()))action=performance.now()-start;
		}
	}
	assert.ok(complete && answer.trim());
	let prefix=0;
	if(!judge){
		const prev=Buffer.from(previous),actual=Buffer.from(JSON.stringify(messages));
		while(prefix<Math.min(prev.length,actual.length)&&prev[prefix]===actual[prefix])prefix++;
		previous=actual.toString();
	}
	return {answer,first,action:action||performance.now()-start,prefix,input:usage?.prompt_tokens??null,cached:usage?.prompt_tokens_details?.cached_tokens??null};
}

void test('M22 M24 单独运行本机虚构任务',async t=>{
	assert.equal(process.env.SCRIBE_LOCAL_V2_EVAL,'1');
	const vault=await tempVault(t);
	const workspace=workspaceObject(vault);
	const control=ownerContext({workspace});
	const seed=makeService(t,vault);
	await seed.updateLibrarySettings(control,{masterEnabled:true});
	for(const [index,summary] of documents.entries())await seed.createRecord(control,{scopeType:'workspace',summary,pinned:index===0,confirmations:{pin:true}});
	await seed.dispose();
	const rows=[];
	for(const mode of ['off','resident','both']) {
		const setup=makeService(t,vault);
		await setup.updateLibrarySettings(control,{masterEnabled:mode!=='off',residentEnabled:true,recallEnabled:mode==='both'});
		await setup.dispose();
		for(const [index,sample] of cases.entries()) {
			const service=makeService(t,vault);
			for(const state of ['cold','warm']) {
				const taskId=[mode,index,state].join('-');
				const ctx=ownerContext({entry:'agent',conversationId:taskId,taskId,workspace,recipient,targetVersion:'v1'});
				const start=performance.now();
				const grant=await service.captureGrant(ctx,{entry:'agent',capturedBy:'submit',workspace,recipient,taskId,targetVersion:'v1',
					request:{conversationId:taskId,instruction:sample.task,refs:[]}});
				const at=performance.now();
				const q=await service.quickPrepare(ctx,{grant,instruction:sample.task});
				const lookup=performance.now()-at;
				const resident=q.residentCards.length?residentPayload(q.residentCards):'';
				const recall=q.recallCards.length?recallPayload(q.recallCards):'';
				const system=appendMainRule('你是中文工作助手。只完成所问任务，使用一句话或要求的清单，依据不足明确说无法确认。',mainRuleFor('agent',q.mainRule));
				if(mode==='off')assert.ok(!resident&&!recall);
				if(mode==='resident')assert.ok(!recall);
				const before=performance.now()-start;
				const main=await call(system,[resident,sample.task,recall].filter(Boolean).join('\n'));
				const hits=sample.refs.filter(i=>(resident+recall).includes(documents[i]!));
				rows.push({mode,state,index,category:sample.category,lookup,first:before+main.first,action:before+main.action,
					input:main.input,cached:main.cached,prefix:main.prefix,answer:main.answer,timeout:q.diagnostics.vector==='timeout',
					resident:q.residentCards.length,recall:q.recallCards.length,hits,refs:sample.refs});
			}
			await service.dispose();
		}
	}
	for(const row of rows){
		const sample=cases[row.index]!;
		const values=sample.kind==='FACT'?{question:sample.task,expected:sample.effect?[sample.effect]:[],forbidden:sample.forbidden,answer:row.answer}:
			{task:sample.task,target:sample.refs.map(i=>documents[i]).join(' '),effect:sample.effect,forbidden:sample.forbidden,response:row.answer};
		const rated=await call(prompt(sample.kind+'.system'),prompt(sample.kind+'.user').replace('{{payload_json}}',JSON.stringify(values)),true);
		const score=scoreReply(rated.answer,sample.kind,sample.refs.length>0,row.answer);
		const outcome=sample.kind==='USE'?judgeUse(score,!!row.hits.length):score.verdict;
		t.diagnostic('V2-SAMPLE '+JSON.stringify({...row,score,outcome}));
	}
});
