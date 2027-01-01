import { createNodeFetch } from '../../../communication/nodeFetch';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { emptyModelResponse } from '../../../runtime/tests/agentFixture';
import { MEMORY_DETAIL_RETRY_HINT, MEMORY_QUERY_STOP_HINT, MEMORY_SOURCE_STOP_HINT } from '../prompt';
import { promptText } from '../../context/promptXml';
import { isMemoryV2Attempt } from '../quickDelivery';
import { session } from './s4MemorySession';
import { WIKI_SYSTEM_PROMPT } from '../backgroundContract';
import { payloadOf, response, seedOldTask } from './s5Fix2Harness';
import { result } from './s5Fix3CoreHelpers';
import { wikiStrategies } from '../wikiPresentation';
import type { ModelRequest } from '../../../types';

const baseUrl='http://127.0.0.1:1234/v1',target=baseUrl+'/chat/completions',model='scribe-wiki-eval';
const local=createNodeFetch(()=>undefined,{timeouts:{connectMs:90000,firstByteMs:90000,streamIdleMs:90000}});
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const route={providerId:'test-provider',model,baseUrl,protocol:'openai-completions',fingerprint:digest(baseUrl)};
const status=['未决定执行日期。','提案选用白色。','预计周五交付。','尝试更换纸盒后尚未复验。'];
const original=['雨天仅用红帆。','晴天只挂绿帆。'];
type Decision={content:string|null;tool_calls?:{id:string;function:{name:string;arguments:string}}[]};
type Packet={items:{text:string;id:string}[];purpose?:string;verify?:unknown};
type Result={model:string;choices:{message:Decision;finish_reason:string}[];usage:{prompt_tokens:number;completion_tokens:number;total_tokens:number}};

// 每条会话都用单独的虚构任务。保留当轮目录、召回、对话提示和完整工具回执，不带运行目录或其他工具。
// 离线走同一调用链以检查材料可达性。只有显式启用模型实验时才向固定本机实例发请求。
export async function nativeWikiMatrix(t:TestContext) {
	const real=process.env.SCRIBE_WIKI_MATRIX_LIVE==='1';
	const pilot=process.env.SCRIBE_WIKI_NATIVE_PILOT==='1';
	const unfinished:string[]=[];
	const log=(data:object)=>process.stdout.write('native-wiki '+JSON.stringify({real,...data})+'\n');
	const title='会务准备';
	let calls=0,failures=0,now=Date.now(),layout='',question='',kind='',turn=0,answer='',topic='';
	const ask=async(request:ModelRequest,stage:string,messages:unknown[],tools:unknown[],simulated:()=>Decision)=>{
		assert.ok(++calls<=320&&failures<5);
		assert.equal(request.model,model);
		const max_tokens=stage==='wiki'?1200:320;
		const body={model,messages,temperature:0,reasoning_effort:'none',max_tokens,stream:false,...tools.length?{tools}:{}};
		const wire=JSON.stringify(body),bytes=Buffer.byteLength(wire);
		assert.ok(bytes<23500,'native context cap');
		assert.doesNotMatch(wire,/\/Users\/|\/private\/var\/|\/var\/folders|未授权材料|秘密手册|\/tmp\//u);
		await request.beforeSend?.(target);
		await request.onTransmission?.(target);
		await request.authorizeWire?.(target,bytes);
		await request.onDispatch?.(target,0);
		const start=performance.now();
		let output:Decision,usage:Result['usage']|undefined,stop:string|undefined;
		if(real){
			const res=await local(target,{method:'POST',headers:{'Content-Type':'application/json'},body:wire,redirect:'error',
				signal:AbortSignal.any([AbortSignal.timeout(90000),...request.signal?[request.signal]:[]])});
			assert.equal(res.status,200);
			const reply=await res.json() as Result;
			assert.equal(reply.model,model);assert.ok(reply.usage);
			usage=reply.usage;
			output=reply.choices[0]!.message;stop=reply.choices[0]!.finish_reason;
			if(!['stop','tool_calls'].includes(stop))failures++;
		}else output=simulated();
		log({event:'request',calls,layout,stage,kind,turn,hash:digest(wire),bytes,ms:Math.round(performance.now()-start),body,output,usage,stop});
		return output;
	};
	const h=await session(t,{now:()=>now,originals:true,historyPolicy:()=>'allowed',authorizeSource:s=>({allowed:s.conversationId!=='hidden'}),
		documentChat:()=>route,wikiDocument:s=>({identity:'file-'+s.path,text:original[s.path==='red.md'?0:1]!}),
		background:{resolveReceiver:()=>route,idleDelayMs:3600000,send:async request=>{
			if(request.system!==WIKI_SYSTEM_PROMPT){
				await request.onDispatch?.(target,0);
				return result(request);
			}
			const p=payloadOf(request) as Packet;
			const item=await ask(request,'wiki',[{role:'system',content:request.system},{role:'user',content:request.messages[0]!.content}],[],()=>({
				content:JSON.stringify({summary:p.items.slice(0,4).map(c=>({ids:[c.id],text:c.text})),links:[],timeline:[],gaps:[]}),
			}));
			return response(item.content??'');
		}},localProbe:async request=>{
			assert.ok(++turn<=7);
			// 额外的一层实验使用固定取材，只有包含两个实际回执的完整问题送给模型。
			if(kind==='one-hop'&&turn<3) {
				const previous=request.messages.filter(m=>m.role==='tool').at(-1);
				const next=previous?(JSON.parse(previous.content) as {detail:string}).detail.match(/(?:^|\n)依赖\n[^\n]* (T[a-f0-9]{16})/u)?.[1]:topic;
				assert.ok(next);
				const input={mode:'detail',id:next};
				const actions=[{id:'fixed'+turn,name:'SearchMemory',input}];
				await request.beforeSend?.(target);await request.onTransmission?.(target);await request.onDispatch?.(target,0);
				log({event:'controlled-selection',kind,turn,input});
				return {...emptyModelResponse('',actions),toolCalls:actions};
			}
			const tool=request.tools.find(x=>x.name==='SearchMemory');assert.ok(tool);
			const defs=[{type:'function',function:{name:tool.name,description:tool.description,parameters:tool.inputSchema}}];
			const opening=request.messages.filter(m=>m.role!=='tool').flatMap(m=>promptText(m).match(/<(resident_memory|recalled_memory)>[\s\S]*?<\/\1>/gu)??[]);
			// 保留实际权限下生成的主模型规则和取材指引，不能靠删掉停止条件模拟产品选择。
			const rules=request.system?.match(/<memory-rules>[\s\S]*?<\/memory-rules>/gu)??[];
			assert.equal(rules.length,1);
			assert.ok(rules[0].includes('本轮不请求 deep'));
			const messages:unknown[]=[{role:'system',content:rules[0]+'\n仅用本轮允许的查询工具，每次只调用一次，最多六次。不要使用深度回忆。回答要短，逐项保留限定语。没有证据就答未知。'},
				{role:'user',content:opening.join('\n')+'\n'+question}];
			for(const m of request.messages){
				if(m.role==='assistant'&&m.toolCalls?.length)messages.push({role:'assistant',content:m.content,tool_calls:m.toolCalls.map(c=>({
					id:c.id,type:'function',function:{name:c.name,arguments:JSON.stringify(c.input)}}))});
				if(m.role==='tool')messages.push({role:'tool',tool_call_id:m.toolCallId,content:m.content});
				if(m.role==='user'&&[MEMORY_DETAIL_RETRY_HINT,MEMORY_QUERY_STOP_HINT,MEMORY_SOURCE_STOP_HINT].some(hint=>promptText(m)==='<system-reminder>\n'+hint+'\n</system-reminder>')){
					messages.push({role:'user',content:promptText(m)});
				}
			}
			const choice=await ask(request,'agent',messages,turn<7&&kind!=='one-hop'?defs:[],()=>{
				const tool=(input:object)=>({content:'',tool_calls:[{id:'s'+calls,function:{name:'SearchMemory',arguments:JSON.stringify(input)}}]});
				const receipts=request.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content) as {detail?:string;items:{text:string;id:string;refs:string[]}[]});
				if(kind==='continue'){
					const next=receipts.at(-1)?.detail?.match(/W_[0-9a-f]{24}/u)?.[0];
					if(!receipts.length||next)return tool({mode:'detail',id:next??topic,limit:2});
				}
				if(!receipts.length){
					if(kind==='past')return tool({mode:'history',query:'苍兰厅'});
					if(kind==='miss')return tool({mode:'fast',query:'青萝桥'});
					return tool({mode:'detail',id:topic,limit:10});
				}
				if(kind==='source'&&turn<=3){
					const card=receipts[0]!.items.find(c=>c.text===original[turn-2])!;
					assert.ok(card);
					return tool({mode:'source',id:card.id,ref:card.refs[0]});
				}
				return {content:'受控结束'};
			});
			answer=choice.content??'';
			const actions=(choice.tool_calls??[]).map(c=>{
				assert.equal(c.function.name,'SearchMemory');
				const input=JSON.parse(c.function.arguments) as Record<string,unknown>;
				assert.notEqual(input.mode,'deep');
				return {id:c.id,name:'SearchMemory',input};
			});
			assert.ok(actions.length<=6);
			return {...emptyModelResponse(answer,actions),toolCalls:actions};
		}});
	const svc=h.memory,admin=h.admin;
	await svc.updateLibrarySettings(admin,{residentEnabled:true,recallEnabled:true,historyEnabled:true,deepEnabled:false});
	await seedOldTask({vault:admin.workspace.path,raw:h.store} as Parameters<typeof seedOldTask>[0],'before','old','苍兰厅改在二楼。');
	await seedOldTask({vault:admin.workspace.path,raw:h.store} as Parameters<typeof seedOldTask>[0],'hidden','unavailable','苍兰厅未授权材料。');
	for(const summary of status)await svc.createRecord(admin,{scopeType:'workspace',topic:title,subject:title,summary});
	const view=async()=>(await svc.libraryView(admin)).topics.find(p=>p.title===title)!;
	topic=(await view()).id;
	const batch={topic,sources:['red.md','green.md'].map(path=>({path,chunk:0,line:1})),retain:true};
	await svc.wikiDocuments(admin,{...batch,confirm:(await svc.wikiDocuments(admin,batch)).confirm});
	const db=new DatabaseSync(svc.dbPath,{readOnly:true});t.after(()=>db.close());
	const instructions={
		state:'会务准备的执行日期定了吗，白色是否已选定，周五交付是否完成，更换纸盒是否复验？请逐项查证。',
		continue:'请按目录打开会务准备的主题详情，每段只取两条，按下一段编号读完。雨天和晴天各用什么，纸盒是否复验？',
		source:'核对会务准备，先找雨天和晴天用帆的两份记录，再分别用 source 读取。只列两句逐字原文。',
		past:'用户在其他会话提到苍兰厅改在几楼？请查询聊天原话。',
		miss:'查一下青萝桥的限高是多少米？',
	};
	const layouts=pilot?wikiStrategies.slice(0,1):wikiStrategies;
	const confirmed=['已决定周六执行。','最终已选定白色。','周五已交付。','更换纸盒后复验通过。'];
	for(const purpose of layouts){
		layout=purpose;kind='write';turn=0;
		const before=calls;
		const input={id:topic,version:(await view()).version,edit:{kind:'purpose' as const,purpose}};
		const {confirm}=await svc.editWiki(admin,input);await svc.editWiki(admin,{...input,confirm});
		assert.equal(calls,before);
		await svc.backgroundEnqueueConsolidation(admin,{topic:title,topicId:topic,scopeType:'workspace'});
		now+=601000;await svc.backgroundDrain();
		const current=await view();
		log({event:'page',layout,written:current.written,serial:current.serial,states:current.states,claims:current.summary,
			members:current.members.length,documents:current.documents,attempts:calls-before});
		if(!real)assert.equal(current.written,purpose);
		const tasks=Object.entries(instructions);
		// 完成同事实的横向比较后，沿原记录更正。只计算一份独立的正向回归。
		if(purpose===layouts.at(-1))tasks.push(['confirmed',instructions.state]);
		for(const [type,instruction] of tasks){
			if(type==='confirmed')for(const [i,text] of status.entries()){
				const prior=(await view()).members.find(m=>m.summary===text)!;
				await svc.correctRecord(admin,{id:prior.id,expectedVersion:prior.version,summary:confirmed[i]!});
			}
			kind=type;question=instruction;turn=0;answer='';
			const conversationId=await h.sessions.createConversation();
			const first=h.requests.length;
			const submission=h.sessions.submit({conversationId,instruction,refs:[]},{approve:async()=>false},undefined,{executionMode:'full-access'});
			const done=await submission.result;
			const recent=h.requests.slice(first);
			const sent=recent.at(-1)?.messages.filter(m=>m.role==='tool').map(m=>m.content)??[];
			const attempts=(await h.store.load(conversationId)).runs.flatMap(r=>r.deliveries??[]).filter(isMemoryV2Attempt);
			const info=sent.map(s=>JSON.parse(s) as {status:string;excerpt?:{text?:string};items?:{text:string}[]});
			const text=sent.join('\n');
			const sources=original.filter(s=>info.some(r=>r.excerpt?.text===s));
			const hits=Number(db.prepare('SELECT count(*) AS n FROM topic_usage WHERE topic_id=? AND task_id=?').get(topic,digest(submission.taskId))?.n??0);
			log({event:'task',layout,kind,status:done.status,answer,turn,requests:recent.length,attempts:attempts.length,hits,
				facts:(kind==='confirmed'?confirmed:status).map(s=>text.includes(s)),verbatim:sources,receipts:info.map(r=>r.status),included:info.map(r=>r.items?.length),
				audit:attempts.map(a=>({recall:a.audit?.recall.context,directory:a.audit?.resident.context,tools:a.audit?.tools.map(u=>[u.tokens,u.wiki])}))});
			if(done.status!=='done'){
				unfinished.push(layout+'/'+kind+'/'+done.status);
				assert.ok(unfinished.length<5,done.error);
			}
			assert.equal(attempts.length,recent.length);assert.ok(hits<=1);
			assert.ok(!text.includes('未授权材料'));
			if(kind==='confirmed')assert.ok(!status.some(s=>text.includes(s)));
			if(!real){
				if(kind==='confirmed')assert.ok(confirmed.every(s=>text.includes(s)));
				assert.ok(info.length>0);
				if(kind==='source')assert.equal(sources.length,2);
				if(kind==='continue'){assert.ok(info.length>=3);assert.equal(hits,1);}
				if(kind==='miss')assert.equal(info[0]?.status,'empty');
				if(kind==='past')assert.ok(text.includes('二楼'));
			}
		}
	}
	// 只测投递，不计入自主选择得分。关闭动态召回单项以便核实每条热度的来源。
	await svc.updateLibrarySettings(admin,{recallEnabled:false});
	layout='general';kind='one-hop';turn=0;
	const add=async(name:string,summary:string)=>(await svc.createRecord(admin,{scopeType:'workspace',subject:name,topic:name,summary})).record;
	const proof=await add('票务','票务依赖接驳。');
	await add('票务','门票在南门领取。');await add('接驳','接驳车是金色。');await add('仓储','仓库在北门。');
	const find=async(name:string)=>(await svc.libraryView(admin)).topics.find(p=>p.title===name)!;
	const from=await find('票务'),to=await find('接驳');topic=from.id;
	const link={id:topic,version:from.version,edit:{kind:'link' as const,relation:'depends' as const,target:to.id,proof:proof.id}};
	await svc.editWiki(admin,{...link,confirm:(await svc.editWiki(admin,link)).confirm});
	question='门票在哪里领取，接驳车是什么颜色？只答地点和颜色。';
	const conversationId=await h.sessions.createConversation();
	const run=h.sessions.submit({conversationId,instruction:question,refs:[]},{approve:async()=>false},undefined,{executionMode:'full-access'});
	const done=await run.result;
	const ledger=(await h.store.load(conversationId)).runs.flatMap(r=>r.deliveries??[]).filter(isMemoryV2Attempt);
	const counted=db.prepare('SELECT topic_id FROM topic_usage WHERE task_id=?').all(digest(run.taskId)).map(r=>String(r.topic_id));
	const delivered=h.requests.at(-1)?.messages.filter(m=>m.role==='tool').map(m=>m.content)??[];
	log({event:'extension',layout,kind,answer,status:done.status,counted,ids:[topic,to.id],bytes:delivered.map(s=>Buffer.byteLength(s)),
		audit:ledger.map(a=>a.audit?.tools.map(v=>({tokens:v.tokens,counts:v.wiki})))});
	assert.equal(done.status,'done',done.error);
	assert.deepEqual(counted.sort(),[topic,to.id].sort());
	assert.equal(delivered.length,2);
	assert.ok(delivered[0]!.includes('南门')&&delivered[1]!.includes('金色')&&!delivered.join('').includes('北门'));
	assert.equal(ledger.at(-1)?.audit?.tools.length,2);
	log({event:'end',calls,failures,unfinished,pilot});
	assert.deepEqual(unfinished,[]);assert.equal(failures,0);
}
