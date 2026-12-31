import { randomUUID } from 'node:crypto';
import { estimateTextTokens } from './budget';
import { canTransferRecord } from './materialPolicy';
import { sha256 } from './scope';
import type { SearchContextInfo } from './searchOps';
import { topicFor } from './topics';
import { currentWiki, memberVersions, wikiReady } from './wikiStore';
import { assignedStrategy, layoutVersion, organizePage, wikiStrategies, type WikiStrategy } from './wikiPresentation';
import { isIndex, navigation, visibleTopics } from './wikiGraph';
import type { MemoryV2Context, MemoryV2Record } from './types';
import type { MemoryV2SearchInput, MemoryV2SearchResult, MemoryV2ToolCard } from './toolTypes';

type Filters = Pick<MemoryV2SearchInput,'scope'|'after'|'before'|'query'|'limit'>;
type Offset={m:number;l:number;g:number};
type Position=Offset & {id:string; stamp:string; strategy:WikiStrategy; filter:string; budget:number};
export type WikiProof = Position & {version:number; next:string; digest:string};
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
	return Object.keys(p).sort().join() === 'budget,digest,filter,g,id,l,m,next,stamp,strategy,version'
		&& /^T[a-f0-9]{16}$/u.test(p.id) && wikiStrategies.includes(p.strategy)
		&& [p.filter,p.digest,p.stamp].every(s=>typeof s==='string'&&hash.test(s))
		&& [p.version,p.budget,p.m,p.l,p.g].every(n=>Number.isSafeInteger(n)&&n>=0)
		&& p.budget<=8000 && (p.next==='' || (typeof p.next==='string' && code.test(p.next)));
}
function taskKey(info:SearchContextInfo,ctx:MemoryV2Context) {
	return sha256(JSON.stringify([info.libraryId,ctx.actor,info.entry,info.workspaceKey,ctx.conversationId,ctx.taskId,
		ctx.targetVersion,ctx.recipient?.fingerprint,info.grantId]));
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
		const refs=new Map(memberVersions(db,id).map(r=>[String(r.record_id),Number(r.version)]));
		const members=available.filter(r=>refs.get(r.id)===r.version && matches(r)).sort((a,b)=>a.id.localeCompare(b.id));
		const index=isIndex(db,id);
		if(!members.length && !(index && all.has(id))) return unavailable();
		const full=members.length===refs.size;
		const links=full?navigation(db,id,all):[];
		const rev=full?currentWiki(db,id):undefined;
		const gaps=full?db.prepare("SELECT question FROM wiki_gaps WHERE topic=? AND state<>'resolved' ORDER BY question").all(id).map(g=>String(g.question)):[];
		const page=rev?.page??{summary:[],timeline:[],links:[],gaps:[]};
		const purpose=db.prepare('SELECT category FROM wiki_labels WHERE topic=?').get(id)?.category;
		const strategy=position?.strategy??assignedStrategy(purpose,input.query||task||String(row.title));
		const filter=fingerprint(input);
		const binding=taskKey(info,ctx);
		const stamp=sha256(JSON.stringify([binding,layoutVersion,strategy,filter,id,version,rev?.serial,links,gaps,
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
		const max=Math.max(0,Math.min(8000,Math.floor(budget)));
		response.detail='已核实主题编号 '+id+' 的详情。\n';
		const fits=()=>estimateTextTokens(JSON.stringify(response))+45<=max;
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
		response.truncated=end.m<members.length || end.l<lines.length || end.g<gaps.length;
		const filters:Filters={scope:input.scope,after:input.after,before:input.before,limit:input.limit,query:input.query};
		let token='';
		if(response.truncated) {
			const key=JSON.stringify([stamp,end]);
			token=proof?.next??repeated.get(key)??('W_'+randomUUID().replace(/-/gu,'').slice(0,24));
			if(!token || !ctx.taskId) return unavailable();
			if(!proof) {
				next.set(token,{binding,id,filters,task:ctx.taskId,strategy,stamp,filter,...end,budget:max});
				repeated.set(key,token);
			}
			response.detail+='还有未读内容，继续用 detail 读取 '+token+'。';
		} else response.detail+='主题已读完。';
		if(filter!==empty && !proof) queries.set(stamp,{task:ctx.taskId??'',filters});
		const receipt={...start,id,version,stamp,filter,budget:max,strategy,next:token,digest:sha256(JSON.stringify(response))};
		if(proof && (receipt.digest!==proof.digest||version!==proof.version||proof.next!==token)) return unavailable();
		wikiProofs.set(response,receipt);
		return response;
	}
	return {resolve,render,release};
}
