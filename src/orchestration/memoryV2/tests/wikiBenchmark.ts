import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ADDRESS, CHAT, harness, payloadOf } from './s5Fix2Harness';
import { ownerContext } from './fixtures';
import { result,json } from './s5Fix3CoreHelpers';
import { WIKI_SYSTEM_PROMPT, type BackgroundCard } from '../backgroundContract';

function distribution(values:number[]) {
	values.sort((a,b)=>a-b);
	return {median:values[Math.floor(values.length/2)],p95:values[Math.ceil(values.length*0.95)-1]};
}
void test('Wiki W31 隔离双库规模与重复读取',async t=>{
	const rows=[];
	for(const count of [1,20,21,41,100]) {
		let now=Date.UTC(2026,5,10),calls=0;
		const h=await harness(t,{consolidate:true,now:()=>now,limits:{dailyLimit:100,monthlyLimit:100},send:async req=>{
			await req.onDispatch!(ADDRESS,0);
			if(req.system!==WIKI_SYSTEM_PROMPT) return result(req);
			calls++;
			const {items}=payloadOf(req) as {items:BackgroundCard[]};
			return json({summary:items.slice(0,4).map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[]});
		}});
		const {service,ctx}=h;
		const started=performance.now();
		const writes:number[]=[];
		let bytes=0;
		for(let i=0;i<count;i++){
			const summary='示例船队第 '+i+' 艘船从甲城出发，经乙城到丙城。';
			bytes+=Buffer.byteLength(summary);
			const begin=performance.now();
			await service.createRecord(ctx,{summary,subject:'船队',topic:'船队',scopeType:'workspace'});
			writes.push(performance.now()-begin);
		}
		const firstReady=performance.now()-started;
		const build=performance.now();
		await service.backgroundEnqueueConsolidation(ctx,{scopeType:'workspace',topic:'船队'});
		await service.backgroundDrain();
		const maintenance=performance.now()-build;
		const topic=(await service.libraryView(ctx)).topics[0]!;
		assert.ok(topic.page);
		const reader={...ctx,taskId:'qa',conversationId:'conv',recipient:CHAT,targetVersion:'v1'};
		const grant=await service.captureGrant(ownerContext(),{entry:'agent',recipient:CHAT,request:{conversationId:'conv',instruction:'船队',refs:[]},
			workspace:ctx.workspace!,capturedBy:'submit',taskId:'qa',targetVersion:'v1'});
		const detail:number[]=[],search:number[]=[];
		let responseBytes=0,segments=0;
		const seen=new Set<string>();
		let key=topic.id;
		while(key && segments<=count+1){
			const response=await service.search(reader,{mode:'detail',id:key},{grant});
			responseBytes+=Buffer.byteLength(JSON.stringify(response));
			segments++;
			for(const card of response.items){assert.ok(!seen.has(card.id));seen.add(card.id);}
			key=response.detail?.match(/W_[0-9a-f]{24}/u)?.[0]??'';
		}
		assert.equal(seen.size,count);
		for(let i=0;i<25;i++) {
			const begin=performance.now();
			const found=await service.search(reader,{query:'船队'},{grant});
			assert.equal(found.status,'ok');
			search.push(performance.now()-begin);
			const start=performance.now();
			assert.equal((await service.search(reader,{mode:'detail',id:topic.id},{grant})).status,'ok');
			detail.push(performance.now()-start);
		}
		const changes=[];
		for(let i=0;i<2;i++) {
			const before=performance.now();
			await service.correctRecord(ctx,{id:topic.members[0]!.id,expectedVersion:i+1,summary:'第 '+i+' 次更正船只出发点。'});
			now+=600000;
			await service.backgroundEnqueueConsolidation(ctx,{scopeType:'workspace',topic:'船队'});
			await service.backgroundDrain();
			changes.push(performance.now()-before);
		}
		const db=new DatabaseSync(service.dbPath,{readOnly:true});
		try {
			const size=(sql:string)=>Number(db.prepare('SELECT count(*) n FROM '+sql).get()?.n);
			rows.push({count,firstReady,maintenance,writes:distribution(writes),detail:distribution(detail),search:distribution(search),
				changes,seen:seen.size,segments,sourceBytes:bytes,pageTextBytes:Buffer.byteLength(topic.summary.join('')),
				pageJsonBytes:Buffer.byteLength(JSON.stringify(topic.page)),responseBytes,calls,requests:h.dispatches,
				archiveBytes:(await stat(service.dbPath)).size,residentBytes:(await stat(join(h.vault,'.scribe-ai/memory-v2/resident.sqlite'))).size,
				revisions:size('wiki_log'),proofs:size('wiki_proofs'),edges:size('wiki_links'),
				orphan:size('topics WHERE id NOT IN (SELECT src FROM wiki_links UNION SELECT dst FROM wiki_links)'),
				broken:size('wiki_links WHERE dst NOT IN (SELECT id FROM topics) OR src NOT IN (SELECT id FROM topics)')});
		} finally {db.close();}
		await service.dispose();
	}
	process.stdout.write('wiki-benchmark '+JSON.stringify(rows)+'\n');
});
