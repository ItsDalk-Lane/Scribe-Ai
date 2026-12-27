import {loadRecord, rowString} from './rows';
import { randomUUID } from 'node:crypto';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import { canTransferText, assertStorable } from './materialPolicy';
import { MemoryV2Error } from './types';
import { sha256 } from './scope';
import { topicKey,day } from './topics';
import { isEffectiveRecord } from './rules';
import type { BackgroundCandidate, Preference } from './backgroundContract';
import { feedbackMeaning } from './feedbackMeaning';
import { instructionFingerprintOf } from './sources';

const local=/(?:本次|这次|本轮|今天|这篇|这份|当前|此项目|项目内|项目组|团队|仅限|仅对|本项目|项目要求|项目规定|这个客户|该客户|这家客户|客户要求|这位客户|这项任务|this (?:project|time|client)|for today)/iu;
const generic=/(?:回答|回复|内容|信息)(?:一定|务必|请|必须|应该|要|应当|更)*(?:准确|正确|有用|清晰|高质量|专业|可靠)[。！.!]?$/u;
const direct=/(?:以后|今后|默认|永远|始终|一律|每次|从现在起|always|by default|never)/iu;
const identity=/(?:我是(?:一名|个|一位)?[^，。]{0,24}(?:工程师|开发者|程序员|设计师|教师|学生|作者|编辑|医生|律师|研究员|经理|译员)|我的(?:职业|母语|工作语言)是|我(?:一直|长期|平时|通常|习惯)(?:都)?(?:使用|用|习惯)|我不会(?:编程|写代码)|my native language|I work as)/iu;
const praise=/(?:很好|很棒|对了|没错|非常好|做得对|这样就好|这样(?:更|很)|容易抓重点|更清楚|我(?:很|非常)?喜欢|请改成|应该改为|纠正|不对|改为|更合适|更好|便于|方便|更容易|good job|works better)/iu;
const indirect=/(?:引用|原文|文档说|同事建议|别人建议|对方要求|如果我是|假设|别人说|转述|项目|专用|代写|[“”「」]|甲方|乙方|工作区|交付物|[该这那此](?:个|位|家|份|篇)?(?:报告|文件|客户|任务)|(?:给|为|对)[^，。！？\s]{1,12}客户|客户[甲乙丙丁A-Z]|(?:文件|资料|文档)(?:中|里|规定)|[?？])/u;
const restrictedScope=/(?:仅在|只在|仅供|仅用于|只适用于|仅适用于|专属|专案|工作组|课题组|指定客户|本仓库|这个仓库|本库|该库|本组|本部门|本团队|这份材料|此文档|\b(?:project|workspace|repository|repo|team|client-specific|this customer|only for)\b)/iu;
const invalid=/[\p{Cc}\p{Zl}\p{Zp}｜|]/u;
export function scopedFeedback(text:string) {
	const source=text.normalize('NFKC').replace(/[\p{Cf}\s]+/gu,'');
	return restrictedScope.test(text) || restrictedScope.test(source) || /委托方|本产品|专门给|特定客户|客户专属|仅为|限于|只供|用在此/u.test(source) || /项目|团队|工作区|本次|仅限|只限|专用|交付物|这个客户|该客户|甲方|乙方/u.test(source);
}
export function validRule(text:string) {
	return !!text.trim() && Array.from(text).length<=80 && !invalid.test(text) && !local.test(text) && !generic.test(text) && canTransferText(text);
}

export function personalChannel(quote:string,source:string) {
	if(local.test(source) || indirect.test(source) || scopedFeedback(source) || !validRule(quote) || !canTransferText(source)) return;
	if(identity.test(quote)) return 'identity';
	if(direct.test(quote)) return 'direct';
	if(approves(quote)) return 'observed';
	return undefined;
}

function approves(quote:string) {
	return praise.test(quote) || /我(?:个人)?(?:更|比较)?(?:喜欢|偏好)|\bI (?:prefer|like|love)\b/iu.test(quote);
}

export interface RuleRow {
	id:string; text:string; channel:string; version:number; locked:number; deleted:number; rank:number;
	record_id:string|null; triggered:number|null; confirmed:number; evidence:string;
}
export type RuleChange={id?:string;version?:number;text?:string;deleted?:boolean;rank?:number};

export function editRule(db:Db,change:RuleChange,now:number) {
	const old=change.id?db.prepare('SELECT * FROM resident.rules WHERE id=?').get(change.id):undefined;
	if (change.id && (!old || old.version!==change.version)) throw new MemoryV2Error('conflict','铁律已更新，请重新读取。');
	const text=(change.text??rowString(old,'text')).trim();
	if(!change.deleted) {
		assertStorable({summary:text});
		if(!validRule(text)) throw new MemoryV2Error('invalid','铁律应为可跨任务复用的单行约定，最多 80 字。');
	}
	const id=change.id??'R'+randomUUID();
	const key=rowString(old,'rule_key')||sha256(topicKey(text));
	if(old) {
		db.prepare('INSERT OR IGNORE INTO resident.rule_history VALUES(?,?,?)').run(id,Number(old.version),String(old.text));
		db.prepare('UPDATE resident.rules SET text=?,rank=?,locked=1,deleted=?,version=version+1,confirmed=? WHERE id=?')
			.run(text,change.rank??Number(old.rank),Number(change.deleted??false),now,id);
	} else {
		db.prepare(`INSERT INTO resident.rules(id,rule_key,text,channel,rank,version,locked,deleted,evidence,promoted,confirmed)
			VALUES(?,?,?,'manual',?,1,1,0,'[]',?,?)`).run(id,key,text,change.rank??now,now,now);
	}
	db.exec('UPDATE executor SET cancelled=1 WHERE owner IS NOT NULL');
	return id;
}

// 在档案库只留原句内的位置及行为组摘要。忘记时与候选一起清除，不保存第二份原文。
export interface PreferenceShape {start:number;end:number;from:number;to:number;behavior:string}
export interface PreferenceMatch {key:string;shape:PreferenceShape}
export function preferenceShape(db:Db,id:string):PreferenceShape|undefined {
	const row=db.prepare('SELECT value FROM meta WHERE key=?').get('preference/'+id);
	return row ? JSON.parse(String(row.value)) as PreferenceShape : undefined;
}

// 只允许删除评价、语气和连接词。受众、否定、顺序、数量和例外即使只少一个字也不能靠模型补齐。
function literalFeedback(quote:string) {
	return quote.replace(/(?:[，,]\s*(?:我(?:很|非常)?喜欢|很好|很棒|这样(?:更清楚|更容易理解|容易理解|很好|更好|容易抓重点)))+[。！.!]?$/u,'');
}

const lead=/^(?:我(?:个人)?(?:很|非常|更|比较)?(?:喜欢|偏好)|以后|今后|默认|请|纠正|I (?:like|prefer|love) |by default |[,，：:\s])*$/iu;
const tail=/^(?:[,，。！!.\s]|我(?:个人)?(?:很|非常|更|比较)?(?:喜欢|偏好)|读起来|这样|更清楚|很棒|很好|更合适|容易抓重点|容易理解|更容易理解|更好|更方便|更直观|更自然|更舒服|更顺畅|works better)*$/iu;
export function preferenceShapeOf(quote:string,p:Preference) {
	const {context,action}=p;
	const start=quote.indexOf(context),end=start+context.length;
	const from=quote.indexOf(action,end),to=from+action.length;
	// 英文引导语和连接词只允许独立成词，不能在 without 等限定词内部切段。
	const cutsWord=(at:number)=>/[a-z]$/iu.test(quote.slice(0,at)) && /^[a-z]/iu.test(quote.slice(at));
	if(start<0 || from<0 || [start,end,from,to].some(cutsWord) || !context.trim() || !action.trim() || !lead.test(quote.slice(0,start))
		|| !/^(?:时|的时候|[,，\s]|我(?:个人)?(?:更|比较)?(?:喜欢|偏好)|默认|请改成|应该改为|\bI (?:like|prefer|love)\b|\bwith\b)*$/iu.test(quote.slice(end,from))
		|| !tail.test(quote.slice(to)) || !canTransferText(context) || !canTransferText(action)
		|| /[/\\@#<>…{}[\]\x60"'：:._]|\p{Cf}|\b(?:https?|www)\b|[\d-]{6,}/iu.test(quote.replace(/[.]$/u,''))
		|| scopedFeedback(quote) || !personalChannel(quote,quote)) return;
	// 防止模型把评价或整条消息直接塞进比较字段。必须有与两段分离的本人表达。
	const outside=quote.slice(0,start)+quote.slice(end,from)+quote.slice(to);
	if((!approves(outside) && !direct.test(outside)) || /我(?:很|更|非常)?喜欢|这样更清楚/u.test(context+action)) return;
	return {start,end,from,to};
}

/** 本地只认已通过引文检查的用户断言。工作区档案本身不因此扩大可见范围。 */
export function noteHabit(db:Db,id:string,c:BackgroundCandidate,sourceIds:string[],source:string,now:number,group?:string,match?:PreferenceMatch) {
	if(c.kind!=='belief' || !c.quote || !source.includes(c.quote) || generic.test(c.summary)) return;
	const channel=personalChannel(c.quote,source);
	if(!channel) return;
	const literal=sha256(topicKey([c.subject,c.when].join('/')));
	// 同一场景下观测到的偏好不能另建一行，绕过用户亲口指定的默认顺序。
	const complete=source.trim()===c.quote.trim();
	const meaning=channel!=='identity' ? feedbackMeaning(c.quote) : undefined;
	// 截取一句不能丢掉消息其他位置的限定，更不能替这个工作区贡献个人证据。
	if(channel==='observed' && (!complete || (c.preference!==undefined && !match))) return;
	// 未提供可比片段的旧格式响应只允许去掉评价后的原话完全相同。旧场景键仅用于尊重已有发布和删除。
	const prior=complete && meaning ? sceneKey(db,meaning.scene,literal) : literal;
	const protectedRule=db.prepare("SELECT 1 FROM resident.rules WHERE rule_key=? AND (locked=1 OR deleted=1 OR channel<>'observed')").get(prior);
	if(channel==='observed' && protectedRule && match?.key!==prior) return;
	const key=match?.key ?? (channel==='observed' ? sha256('literal-feedback/'+literalFeedback(c.quote)) : prior);
	const rationale=/(?:因为|为了|便于|方便|这样|所以|容易|以便|原因)/u.test(c.quote)?'':'（遵循用户明确约定）';
	const text=c.quote+rationale;
	if(!validRule(text)) return;
	const previous=db.prepare('SELECT evidence FROM habits WHERE record_id=?').get(id);
	// 更正时旧版证据不能转而支持新做法。相同结论补证时保持原来的判定和分组。
	if(previous && previous.evidence!==text) db.prepare('DELETE FROM habit_proofs WHERE record_id=?').run(id);
	for(const sid of sourceIds) {
		const row=db.prepare("SELECT * FROM sources WHERE id=? AND status='active' AND kind='message'").get(sid);
		if(!row) continue;
		db.prepare('INSERT OR IGNORE INTO habit_proofs(record_id,source_id,group_id,channel,at) VALUES(?,?,?,?,?)')
			.run(id,sid,group??String(row.independence_key),channel,now);
	}
	if(previous?.evidence===text) return;
	db.prepare('DELETE FROM meta WHERE key=?').run('preference/'+id);
	if(match) db.prepare('INSERT INTO meta VALUES(?,?)').run('preference/'+id,JSON.stringify(match.shape));
	db.prepare(`INSERT INTO habits(record_id,rule_key,channel,evidence,supports) VALUES(?,?,?,?,0)
		ON CONFLICT(record_id) DO UPDATE SET channel=excluded.channel,evidence=excluded.evidence,rule_key=excluded.rule_key`).run(id,key,channel,text);
}

// 只有明确确认的个人写入才可建立铁律。保留关联以便撤销、忘记和来源复核。
export function confirmRule(db:Db,record:import('./types').MemoryV2Record,now:number) {
	if(record.scope.type!=='personal'||!record.pinned||!validRule(record.summary))
		throw new MemoryV2Error('invalid','个人铁律必须是可跨任务复用的简短个人约定。');
	const key=sha256(topicKey(record.summary));
	const existing=db.prepare('SELECT * FROM resident.rules WHERE rule_key=? OR record_id=? ORDER BY record_id=? DESC LIMIT 1')
		.get(key,record.id,record.id);
	if(existing && existing.record_id!==record.id && existing.locked) {
		if(!existing.deleted && existing.text===record.summary) return;
		throw new MemoryV2Error('conflict','请先核对已编辑或删除的铁律。');
	}
	const id=editRule(db,{text:record.summary,...(existing && {id:String(existing.id),version:Number(existing.version)})},now);
	db.prepare("UPDATE resident.rules SET channel='confirmed',record_id=?,rule_key=? WHERE id=?").run(record.id,key,id);
}

function reconcileConfirmed(db:Db,id:string) {
	const rule=db.prepare("SELECT * FROM resident.rules WHERE channel='confirmed' AND record_id=?").get(id);
	if(!rule) return;
	const record=loadRecord(db,id,{includeForgotten:true,includePurged:true});
	if(!record || record.status==='purged') {
		db.prepare('DELETE FROM resident.rule_history WHERE id=?').run(String(rule.id));
		db.prepare("UPDATE resident.rules SET deleted=1,text='',evidence='[]',version=version+1 WHERE id=?").run(String(rule.id));
	} else if(!rule.deleted && (!record.pinned || record.scope.type!=='personal' || record.summary!==rule.text || record.status==='forgotten')) {
		db.prepare('UPDATE resident.rules SET deleted=1,version=version+1 WHERE id=?').run(String(rule.id));
	}
}

export const originalQuote=(text:string)=>text.replace(/（遵循用户明确约定）$/u,'');
const sceneDigest=(scene:string)=>sha256('feedback-scene/'+scene);

// 已发布或删除的行保留原有归属。这里只登记场景摘要，不复制工作区内容。
function sceneKey(db:Db,scene:string,literal:string) {
	const key=sceneDigest(scene);
	const alias=db.prepare('SELECT value FROM meta WHERE key=?').get('feedback/'+key);
	return alias ? rowString(alias,'value') || literal : key;
}

// 新偏好只使用已核准的行为组。其余部分用于复核已有记录，不把不同原话的新反馈合并。
function behavior(db:Db,key:string,text:string,id:string) {
	const shape=preferenceShape(db,id);
	if(shape) return shape.behavior;
	const quote=originalQuote(text);
	const meaning=feedbackMeaning(quote);
	if(meaning && sceneKey(db,meaning.scene,'')===key) return JSON.stringify([meaning.scene,meaning.action]);
	return topicKey(literalFeedback(quote));
}

function corrected(db:Db, r:import('./types').MemoryV2Record) {
	if(!r.manualLocked) return false;
	const basis=db.prepare(`SELECT summary,body,conditions,subject,topic,event_date
		FROM record_versions WHERE record_id=? AND manual_locked=0 ORDER BY version DESC LIMIT 1`).get(r.id);
	return !basis || basis.summary!==r.summary || basis.body!==r.body || basis.conditions!==r.conditions
		|| (basis.subject??'')!==(r.subject??'') || (basis.topic??'')!==(r.topic??'') || (basis.event_date??null)!==(r.eventDate??null);
}

type Proof = {record_id:string;source_id:string;group_id:string;task_id:string;conversation_id:string;at:number};
type Observation = {id:string;text:string;demoted:number|null;proofs:Proof[]};

export function branchGroup(root:string) {
	return sha256(JSON.stringify([root]));
}

// 同一任务、同一交付物或同一分支的不同引文只能贡献一次。
function independent(proofs:Proof[]) {
	const lineage=new Set(proofs.map(p=>p.group_id));
	const groups=new Set<string>(), tasks=new Set<string>();
	return proofs.filter(p=>{
		const root=branchGroup(p.conversation_id);
		const duplicate=groups.has(p.group_id)||tasks.has(p.task_id)||groups.has(root);
		if(lineage.has(root)) groups.add(root);
		groups.add(p.group_id);
		tasks.add(p.task_id);
		return !duplicate;
	});
}

// 用发布时选定的来源反查当前版本。每一份证明都要走工作区和来源复核，不能只查展示文字来自哪一条。
export function ruleSupportIds(db:Db,rule:Record<string,unknown>,available?:(id:string)=>boolean):string[]|undefined {
	const id=rowString(rule,'record_id');
	if(!id) return rule.channel==='manual' ? [] : undefined;
	if(rule.channel!=='observed') {
		if(available && !available(id)) return;
		if(rule.channel==='confirmed') return [id];
		if(rule.channel!=='direct' && rule.channel!=='identity') return;
		const source=db.prepare('SELECT * FROM habits WHERE record_id=? AND rule_key=? AND channel=? AND supports>0')
			.get(id,String(rule.rule_key),rule.channel);
		return source && (rule.locked || rule.text===source.evidence) ? [id] : undefined;
	}
	const proofs=db.prepare(`SELECT p.*,s.conversation_id,s.task_id,h.evidence AS statement FROM json_each(?) e
		JOIN habit_proofs p ON p.source_id=e.value AND p.channel='observed'
		JOIN habits h ON h.record_id=p.record_id AND h.channel='observed' AND h.rule_key=?
		JOIN records r ON r.id=p.record_id AND r.status='active' AND r.verification='ok' AND r.scope_type='workspace'
		JOIN record_sources rs ON rs.record_id=r.id AND rs.source_id=p.source_id AND rs.version=r.current_version
		JOIN sources s ON s.id=rs.source_id AND s.status='active' AND s.workspace_key=r.scope_key
		WHERE h.supports>=2 ORDER BY e.key`).all(rowString(rule,'evidence'),rowString(rule,'rule_key'))
		.filter(p=>!available || available(String(p.record_id))) as (Proof & {statement:string})[];
	// 展示原话必须仍有可见依据。多份相同的原话中任一份失权，其余独立证据仍可重新证明该行。
	if(!proofs.some(p=>rule.locked?p.record_id===id:p.statement===rule.text) || independent(proofs).length<2) return;
	return [...new Set(proofs.map(p=>p.record_id))];
}

function observationGroups(db:Db,key:string,now:number) {
	const groups=new Map<string,Observation[]>();
	const candidates=db.prepare(`SELECT * FROM habits WHERE rule_key=? AND channel='observed' ORDER BY record_id`).all(key);
	const sources=db.prepare(`SELECT p.*,s.conversation_id,s.task_id FROM habit_proofs p JOIN sources s ON s.id=p.source_id
		JOIN record_sources rs ON rs.source_id=p.source_id AND rs.record_id=p.record_id AND rs.version=?
		WHERE p.record_id=? AND p.channel='observed' AND s.status='active' AND s.kind='message'
		AND s.task_id IS NOT NULL AND s.workspace_key=? ORDER BY p.at,p.source_id`);
	for(const row of candidates) {
		const id=String(row.record_id), text=String(row.evidence), r=loadRecord(db,id);
		const valid=r && r.scope.type==='workspace' && isEffectiveRecord(r,now) && !corrected(db,r)
			&& personalChannel(originalQuote(text),originalQuote(text))==='observed';
		const proofs=valid ? sources.all(r.version,id,r.scope.key) as Proof[] : [];
		if(!proofs.length) {
			if(row.supports) db.prepare('UPDATE habits SET supports=0 WHERE record_id=?').run(id);
			continue;
		}
		const label=behavior(db,key,text,id), group=groups.get(label)??[];
		group.push({id,text,demoted:row.demoted as number|null,proofs});
		groups.set(label,group);
	}
	return groups;
}

// 个人层只汇总同一行为的证据标识。工作区事实、来源归属、主题和检索范围均保持不变。
function refreshObserved(db:Db,key:string,now:number) {
	const rule=db.prepare('SELECT * FROM resident.rules WHERE rule_key=?').get(key);
	const eligible:{anchor:Observation;proofs:Proof[]}[]=[];
	for(const group of observationGroups(db,key,now).values()) {
		const proofs=group.flatMap(o=>o.proofs).sort((a,b)=>a.at-b.at||a.source_id.localeCompare(b.source_id));
		const supports=independent(proofs).length;
		const watermark=Math.max(0,...group.map(o=>o.demoted??0));
		for(const item of group) db.prepare('UPDATE habits SET supports=? WHERE record_id=? AND supports<>?').run(supports,item.id,supports);
		if(supports<2 || supports<=watermark) continue;
		const anchor=group.find(o=>o.id===rule?.record_id)??group.find(o=>o.id===proofs[0]!.record_id)!;
		eligible.push({anchor,proofs});
	}
	if(rule && (rule.channel!=='observed' || rule.deleted || rule.locked)) return;
	// 同一场景有多个相互竞争的有效做法时，不能按工作区或写入顺序选一个。
	if(eligible.length!==1) {
		if(rule) db.prepare('DELETE FROM resident.rules WHERE id=?').run(String(rule.id));
		return;
	}
	const {anchor,proofs}=eligible[0]!;
	const evidence=JSON.stringify(proofs.map(p=>p.source_id));
	if(rule?.record_id===anchor.id && rule.text===anchor.text && rule.evidence===evidence) return;
	db.prepare(`INSERT INTO resident.rules(id,rule_key,text,channel,rank,version,locked,deleted,record_id,evidence,promoted,confirmed)
		VALUES(?,?,?,'observed',?,1,0,0,?,?,?,?) ON CONFLICT(rule_key) DO UPDATE SET
		version=version+1,text=excluded.text,record_id=excluded.record_id,evidence=excluded.evidence,confirmed=excluded.confirmed`)
		.run('R'+randomUUID(),key,anchor.text,now,anchor.id,evidence,now,proofs.at(-1)!.at);
}

// 只校验新双库中已留存的候选。原话必须能和整条任务指令对上，不能用旧摘句推断个人范围。
function indexFeedback(db:Db) {
	const rows = db.prepare(`SELECT h.record_id,h.rule_key,h.evidence,h.channel,r.id AS published
		FROM habits h LEFT JOIN resident.rules r ON r.rule_key=h.rule_key
		WHERE h.channel='observed' OR (h.channel='direct' AND r.id IS NOT NULL)`).all();
	const check = db.prepare(`SELECT 1 FROM habit_proofs p JOIN sources s ON s.id=p.source_id
		WHERE p.record_id=? AND p.channel='observed' AND
		(s.kind<>'message' OR s.ordinal IS NOT 0 OR s.instruction_fingerprint IS NOT ?) LIMIT 1`);
	const scenes = new Map<string,{published:Set<string>;candidates:string[]}>();
	for(const row of rows) {
		if(preferenceShape(db,String(row.record_id))) continue;
		const text=originalQuote(String(row.evidence));
		const meaning=feedbackMeaning(text);
		if(!meaning || personalChannel(text,text)!==row.channel) continue;
		const key=sceneDigest(meaning.scene);
		const group=scenes.get(key)??{published:new Set<string>(),candidates:[]};
		if(row.published) group.published.add(String(row.rule_key));
		else if(!check.get(String(row.record_id),instructionFingerprintOf(text))) group.candidates.push(String(row.record_id));
		scenes.set(key,group);
	}
	const assign=db.prepare('UPDATE habits SET rule_key=? WHERE record_id=? AND rule_key<>?');
	for(const [key,{published,candidates}] of scenes) {
		// 已有多个发布版本时不猜测应当保留哪条，仍走原有逐字匹配。
		const target=published.size>1?'':published.values().next().value??key;
		if(published.size) db.prepare('INSERT OR IGNORE INTO meta VALUES(?,?)').run('feedback/'+key,target);
		if(target) for(const id of candidates) assign.run(target,id,target);
	}
}

// 升级后首次取得后台执行权时，仅重算本库已经核验过的候选。无需读取旧文件或重放历史任务。
export function reconcileObservations(db:Db,now:number) {
	const join=db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('observations_joined','1')").run().changes;
	const index=db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('feedback_scenes','1')").run().changes;
	if(!join && !index) return false;
	if(index) indexFeedback(db);
	const groups=db.prepare(`SELECT rule_key FROM habits WHERE channel='observed'
		GROUP BY rule_key HAVING COUNT(*)>1`).all();
	for(const row of groups) refreshObserved(db,String(row.rule_key),now);
	return groups.length>0;
}

export function refreshHabit(db:Db,id:string,now:number) {
	reconcileConfirmed(db,id);
	const r=loadRecord(db,id,{includeForgotten:true,includePurged:true});
	const habit=db.prepare('SELECT * FROM habits WHERE record_id=?').get(id);
	if(!habit) return;
	const rule=db.prepare('SELECT * FROM resident.rules WHERE rule_key=?').get(String(habit.rule_key));
	if(!r || r.status==='purged' || r.status==='forgotten') {
		db.prepare('DELETE FROM habit_proofs WHERE record_id=?').run(id);
		db.prepare('DELETE FROM habits WHERE record_id=?').run(id);
		db.prepare('DELETE FROM meta WHERE key=?').run('preference/'+id);
		if(rule?.record_id===id && (rule.locked || habit.channel!=='observed')) {
			db.prepare('DELETE FROM resident.rule_history WHERE id=?').run(String(rule.id));
			db.prepare("UPDATE resident.rules SET deleted=1,text='',evidence='[]',version=version+1 WHERE record_id=?").run(id);
		}
		if(habit.channel==='observed') refreshObserved(db,String(habit.rule_key),now);
		return;
	}
	if(habit.channel==='observed') {
		refreshObserved(db,String(habit.rule_key),now);
		return;
	}
	const refs=db.prepare(`SELECT p.* FROM habit_proofs p JOIN sources s ON s.id=p.source_id
		JOIN record_sources rs ON rs.source_id=p.source_id AND rs.record_id=p.record_id
		WHERE p.record_id=? AND rs.version=? AND s.status='active' ORDER BY p.at`).all(id,r.version);
	// 更正档案时保留历史来源供追溯，但它们只能证明原结论。改标题或排序不会撤销资格。
	// 直接编辑过的个人行以用户版本为准，仍须通过正常的来源与权限复核。
	const n=!rule?.locked && corrected(db,r)?0:new Set(refs.map(row=>row.group_id)).size;
	db.prepare('UPDATE habits SET supports=? WHERE record_id=?').run(n,id);
	if (rule?.locked || rule?.deleted) return;
	if(!n || r.verification!=='ok' || r.status!=='active' || (habit.demoted!=null && n<=Number(habit.demoted))) {
		db.prepare('DELETE FROM resident.rules WHERE record_id=? AND locked=0').run(id);
		return;
	}
	if(rule && rule.record_id!==id && habit.channel!=='direct') return;
	const text=String(habit.evidence);
	if (!validRule(text)) return;
	if (rule && rule.text!==text) db.prepare('INSERT OR IGNORE INTO resident.rule_history VALUES(?,?,?)').run(String(rule.id),Number(rule.version),String(rule.text));
	db.prepare(`INSERT INTO resident.rules(id,rule_key,text,channel,rank,version,locked,deleted,record_id,evidence,promoted,confirmed)
		VALUES(?,?,?,?,?,1,0,0,?,?,?,?) ON CONFLICT(rule_key) DO UPDATE SET
		version=version+1,text=excluded.text,record_id=excluded.record_id,channel=excluded.channel,evidence=excluded.evidence,
		confirmed=excluded.confirmed WHERE locked=0 AND deleted=0`).run('R'+randomUUID(),String(habit.rule_key),text,String(habit.channel),now,id,
		JSON.stringify(refs.map(row=>row.source_id)),now,Number(refs.at(-1)?.at??now));
}

export function demoteRules(db:Db,now:number,lines:number,bytes:number) {
	const rules=db.prepare('SELECT * FROM resident.rules WHERE deleted=0').all();
	if(rules.length<lines*0.8/3 && rules.reduce((total,r)=>total+Buffer.byteLength(String(r.text))+1,0)<bytes*0.8/3) return;
	for(const r of rules) {
		if(r.channel!=='observed'||r.locked||r.displayed==null || now-Math.max(Number(r.promoted),Number(r.triggered),Number(r.confirmed))<60*day) continue;
		db.prepare("UPDATE habits SET demoted=supports WHERE rule_key=? AND channel='observed' AND supports>=2").run(String(r.rule_key));
		db.prepare('DELETE FROM resident.rules WHERE id=?').run(String(r.id));
	}
}
