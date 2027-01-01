import { waitingQuestions } from './wikiQuestions';
import { randomUUID } from 'node:crypto';
import { estimateTextTokens } from './budget';
import { canTransferRecord } from './materialPolicy';
import { sha256 } from './scope';
import type { SearchContextInfo } from './searchOps';
import { topicFor } from './topics';
import { currentWiki, effectiveMembers, hasPolicy, wikiReady } from './wikiStore';
import { assignedStrategy, layoutVersion, organizePage, wikiStrategies, type WikiStrategy } from './wikiPresentation';
import { isIndex, navigation, visibleTopics } from './wikiGraph';
import type { MemoryV2Context, MemoryV2Record } from './types';
import type { MemoryV2SearchInput, MemoryV2SearchResult, MemoryV2ToolCard } from './toolTypes';

type Filters = Pick<MemoryV2SearchInput,'scope'|'after'|'before'|'query'|'limit'>;
type Offset={m:number;l:number;g:number};
type Position=Offset & {id:string; stamp:string; strategy:WikiStrategy; filter:string; budget:number};
// 只累计本次实际显示的小节，避免根据材料里的相似文字或题名推断已发送的链接数。
type Counts=[links:number,claims:number,states:number,locations:number];
export type WikiProof = Position & {version:number; next:string; digest:string;counts?:Counts};
type Pointer=Position & {binding:string; task:string; filters:Filters};
export const wikiProofs=new WeakMap<MemoryV2SearchResult,WikiProof>();
const code=/^W_[a-f0-9]{24}$/u;
const hash=/^[a-f0-9]{64}$/u;
const keys=['scope','after','before','query','limit'] as const;
const fingerprint=(input:Filters)=>sha256(JSON.stringify(keys.map(k=>input[k])));
const empty=fingerprint({});
export function validWikiProof(input:unknown):input is WikiProof {
	if(!input||typeof input!=='object') return false;
	const p=input as WikiProof;
	return Object.keys(p).sort().join() === ('budget,'+(p.counts?'counts,':'')+'digest,filter,g,id,l,m,next,stamp,strategy,version')
		&& (!p.counts||(Array.isArray(p.counts)&&p.counts.length===4&&p.counts.every(n=>Number.isSafeInteger(n)&&n>=0)))
		&& /^T[a-f0-9]{16}$/u.test(p.id) && wikiStrategies.includes(p.strategy)
		&& [p.filter,p.digest,p.stamp].every(s=>typeof s==='string'&&hash.test(s))
		&& [p.version,p.budget,p.m,p.l,p.g].every(n=>Number.isSafeInteger(n)&&n>=0)
		&& p.budget<=8000 && (p.next==='' || (typeof p.next==='string' && code.test(p.next)));
}
function taskKey(info:SearchContextInfo,ctx:MemoryV2Context) {
	return sha256(JSON.stringify([info.libraryId,ctx.actor,info.entry,info.workspaceKey,ctx.conversationId,ctx.taskId,
		ctx.targetVersion,ctx.recipient,info.grantId,info.scopes]));
}

export function createWikiReader() {
	const next=new Map<string,Pointer>();
	const queries=new Map<string,{task:string; filters:Filters}>();
	const repeated=new Map<string,string>();
	function release(task:string) {
		for (const [key,p] of next) if (p.task===task) next.delete(key);
		for (const [key,p] of queries) if(p.task===task) queries.delete(key);
		for (const [k,v] of repeated) if(!next.has(v)) repeated.delete(k);
	}
	function resolve(info:SearchContextInfo,ctx:MemoryV2Context,input:MemoryV2SearchInput,proof?:WikiProof) {
		const binding=taskKey(info,ctx);
		if(proof) {
			const filters=queries.get(proof.stamp)?.filters??{};
			if(!validWikiProof(proof)||fingerprint(filters)!==proof.filter || (proof.next&&!next.has(proof.next))) return;
			return {input:{...filters,id:proof.id,mode:'detail' as const},position:proof};
		}
		if(input.mode!=='detail'||!input.id?.startsWith('W_')) return {input};
		const pointer=next.get(input.id);
		if(!pointer || pointer.binding!==binding || keys.some(k=>input[k]!==undefined && input[k]!==pointer.filters[k])) return;
		return {input:{...pointer.filters,id:pointer.id,mode:input.mode},position:pointer};
	}

	function render(info:SearchContextInfo,ctx:MemoryV2Context,input:MemoryV2SearchInput,eligible:MemoryV2Record[],
		matches:(r:MemoryV2Record)=>boolean,card:(r:MemoryV2Record)=>MemoryV2ToolCard,task:string,budget:number,
		position?:Position, proof?:WikiProof):MemoryV2SearchResult {
		const db=info.db;
		const result=(status:MemoryV2SearchResult['status']):MemoryV2SearchResult=>({
			status,items:[],analysis:null,excerpt:null,job:null,gaps:[],truncated:false,detail:null,
		});
		const unavailable=()=>result(position?'stale':'unavailable');
		const row=topicFor(db,input.id!);
		if(!row || !wikiReady(db)) return unavailable();
		const id=String(row.id), version=Number(row.version);
		const available=eligible.filter(canTransferRecord);
		const all=visibleTopics(db,available);
		const refs=new Map(effectiveMembers(db,id).map(r=>[String(r.record_id),Number(r.version)]));
		const members=available.filter(r=>refs.get(r.id)===r.version && matches(r)).sort((a,b)=>a.id.localeCompare(b.id));
		const index=isIndex(db,id);
		if(!members.length && !(index && all.has(id))) return unavailable();
		const full=members.length===refs.size;
		const links=full?navigation(db,id,all):[];
		const rev=full?currentWiki(db,id):undefined;
		const gaps=full&&hasPolicy(db)?waitingQuestions(db,id):[];
		const page=rev?.page??{summary:[],timeline:[],links:[],gaps:[]};
		const purpose=db.prepare('SELECT category FROM wiki_labels WHERE topic=?').get(id)?.category;
		const strategy=position?.strategy??assignedStrategy(purpose,input.query||task||String(row.title));
		const filter=fingerprint(input);
		const binding=taskKey(info,ctx);
		const dependencies=links.map(link=>[link.id,effectiveMembers(db,link.id),
			db.prepare('SELECT src,dst,proof FROM wiki_links WHERE (src=? AND dst=?) OR (src=? AND dst=?) ORDER BY kind')
				.all(id,link.id,link.id,id)]);
		const sources=hasPolicy(db)?members.flatMap(r=>r.sourceIds.map(source=>db.prepare('SELECT s.fingerprint,s.status,d.generation FROM sources s JOIN record_sources r ON s.id=r.source_id LEFT JOIN wiki_sources d ON d.record=r.record_id WHERE s.id=? AND r.record_id=? AND r.version=?').get(source,r.id,r.version))):[];
		const stamp=sha256(JSON.stringify([binding,layoutVersion,strategy,filter,id,version,rev?.serial,links,gaps,dependencies,sources,
			members.map(r=>[r.id,r.version,r.sourceIds])]));
		if(position && (position.stamp!==stamp||position.id!==id)) return unavailable();
		const locations=new Map<string,string>();
		if(full) for(const r of db.prepare('SELECT record,location FROM wiki_documents WHERE record IN (SELECT record_id FROM wiki_members WHERE topic_id=?)').all(id))
			locations.set(String(r.record),String(r.location));
		const parts=organizePage(page,members,links,strategy,locations);
		// 保留小主题的直接阅读体验。较大的主题只使用分页成员卡，避免重复占用上下文。
		if(members.length<=3 && !rev) for(const r of members) {
			if(Array.from(r.summary).length<=180) parts.push({label:'基础记忆',text:r.summary,ids:[r.id]});
		}
		const lines=parts.map(p=>{
			const text=(page.summary.some(c=>c.text===p.text)&&p.label!=='时间线'?(p.label==='核心结论'?'主题概要':p.label+' · 主题概要'):p.label)+'\n'+p.text+(p.ids.length?'（'+p.ids.join('、')+'）':'');
			return Array.from(text).length>950?'请按成员编号核对完整条件。':text;
		});
		const start={m:position?.m??0,l:position?.l??0,g:position?.g??0};
		const end={...start};
		const response=result('ok');
		const max=position?.budget??Math.max(0,Math.min(8000,Math.floor(budget)));
		response.detail='已核实主题编号 '+id+' 的详情。\n';
		const additional=members.filter(r=>r.body.trim()&&r.body.trim()!==r.summary.trim());
		const bodyNote=additional.length?'成员可能另有正文和例外，请按成员编号用 detail 核对。\n':'';
		response.detail+=bodyNote;
		if(rev&&rev.strategy!==strategy) response.detail+='当前按新用途阅读，上次编写的事实仍待按新用途重建。\n';
		// 续读提示本身也参与转义后计量。只列当段位置和条数，不复述查询词或范围。
		const nextHint=(token:string)=>'下一段参数 '+JSON.stringify({mode:'detail',id:token,limit:input.limit});
		const finished=additional.length?'主题列表已读完，正文另读。':'主题已读完。已有依据请直接作答。核对状态不必另查原文。';
		const reserve=Math.max(estimateTextTokens(JSON.stringify(finished)),estimateTextTokens(JSON.stringify(nextHint('W_'+'0'.repeat(24)))));
		const fits=()=>estimateTextTokens(JSON.stringify(response))+reserve<=max;
		while(end.l<lines.length) {
			const old=response.detail;
			response.detail+=lines[end.l]+'\n';
			if(Array.from(response.detail).length>1090||!fits()){response.detail=old;break;}
			end.l++;
		}
		while(end.g<gaps.length&&response.gaps.length<3) {
			response.gaps.push(gaps[end.g]!);
			if(!fits()){response.gaps.pop();break;}
			end.g++;
		}
		while(end.m<members.length&&response.items.length<(input.limit??20)) {
			response.items.push(card(members[end.m]!));
			if(!fits()){response.items.pop();break;}
			end.m++;
		}
		if(end.l===start.l && end.g===start.g && end.m===start.m) return result('budget');
		const more=end.m<members.length || end.l<lines.length || end.g<gaps.length;
		response.truncated=more||additional.length>0;
		const filters:Filters={scope:input.scope,after:input.after,before:input.before,limit:input.limit,query:input.query};
		let token='';
		if(more) {
			const key=JSON.stringify([stamp,end,max]);
			token=proof?.next??repeated.get(key)??('W_'+randomUUID().replace(/-/gu,'').slice(0,24));
			if(!token || !ctx.taskId) return unavailable();
			response.detail+=nextHint(token);
		} else response.detail+=finished;
		if(estimateTextTokens(JSON.stringify(response))>Math.min(max,budget)) return result('budget');
		if(token && !proof && !next.has(token)) {
			next.set(token,{binding,id,filters,task:ctx.taskId!,strategy,stamp,filter,...end,budget:max});
			repeated.set(JSON.stringify([stamp,end,max]),token);
		}
		if(filter!==empty && !proof) queries.set(stamp,{task:ctx.taskId??'',filters});
		const counts:Counts=[0,0,0,0];
		for(let i=start.l;i<end.l;i++){
			const part=parts[i]!;
			if(lines[i]==='请按成员编号核对完整条件。')continue;
			if(['上级主题','下级主题','被依赖','依赖','相关主题'].includes(part.label))counts[0]++;
			if(part.label==='时间线'||page.summary.some(c=>c.text===part.text&&part.label!=='适用条件'))counts[1]++;
			if(['未决','备选方案','预计','进展','决定'].includes(part.label))counts[2]++;
			if(part.label==='依据')counts[3]++;
		}
		const receipt={...start,id,version,stamp,filter,budget:max,strategy,next:token,counts,digest:sha256(JSON.stringify(response))};
		if(proof?.counts&&counts.some((n,i)=>proof.counts![i]!==n))return unavailable();
		if(proof && (receipt.digest!==proof.digest||version!==proof.version||proof.next!==token)) return unavailable();
		wikiProofs.set(response,receipt);
		return response;
	}
	return {resolve,render,release};
}
