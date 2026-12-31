import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { harness, ADDRESS, payloadOf, response, CHAT } from './s5Fix2Harness';
import { WIKI_SYSTEM_PROMPT, type BackgroundCard } from '../backgroundContract';
import { questions,snapshot, type Split } from './wikiCorpus';
import { ownerContext } from './fixtures';

// 只在冻结版本提取 A 组可达记录编号。只输出虚构题号与短序号，不保存模型消息、工作区和真实记录编号。
export async function captureControl(t:TestContext,split:Split) {
	const control:Record<string,string[]>={};
	const groups=new Map<string,ReturnType<typeof questions>>();
	for(const q of questions(split)) {
		const id=[q.family,q.index,q.round].join('/');
		groups.set(id,[...groups.get(id)??[],q]);
	}
	for(const cases of groups.values()) {
		const {family,index,round}=cases[0]!;
		const snap=snapshot(family,index,round);
		let now=Date.UTC(2026,5,15);
		const h=await harness(t,{now:()=>now,send:async req=>{
			await req.onDispatch!(ADDRESS,0);
			if(req.system!==WIKI_SYSTEM_PROMPT) return response('{"proposals":[]}');
			const cards=payloadOf(req).items as BackgroundCard[];
			return response(JSON.stringify({summary:cards.slice(0,4).map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[]}));
		}});
		const lookup=new Map<string,string>();
		for(const item of snap.allowed) {
			const {record}=await h.service.createRecord(h.ctx,{scopeType:'workspace',topic:item.topic,subject:item.topic,summary:item.text,eventDate:item.date});
			lookup.set(record.id,item.key);
		}
		now+=600000;
		await h.service.backgroundDrain();
		const view=await h.service.libraryView(h.ctx);
		for(const q of cases) {
			const ctx={...h.ctx,recipient:CHAT,conversationId:q.id,taskId:q.id,targetVersion:'fixture'};
			const grant=await h.service.captureGrant(ownerContext(),{entry:'agent',workspace:ctx.workspace!,recipient:CHAT,
				taskId:q.id,targetVersion:'fixture',capturedBy:'submit',request:{conversationId:q.id,instruction:q.question,refs:[]}});
			const options={grant,instruction:q.question};
			const start=await h.service.quickPrepare(ctx,options);
			const found=await h.service.search(ctx,{mode:'fast',query:q.question,limit:3},options);
			const root=view.topics.find(topic=>topic.members.some(member=>member.id===found.items[0]?.id));
			const page=root?await h.service.search(ctx,{mode:'detail',id:root.id},options):undefined;
			const ids=[...start.recallCards,...found.items,...page?.items??[]].map(c=>lookup.get(c.id));
			assert.ok(ids.every(Boolean));
			control[q.id]=[...new Set(ids as string[])];
		}
		await h.service.dispose();
	}
	return control;
}
