import { createKnowledgeAccess } from '../knowledge/chatAccess';
import type { KnowledgeHost } from '../knowledgeHost';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import { prepareRecordCreation } from './recordWrite';
import { readLibrarySettings, settingsConfigVersion, assertContextWritable, assertMasterEnabled, type MemoryV2Internal } from './internal';
import { sha256 } from './scope';
import { MemoryV2Error, type MemoryV2Context, type MemoryV2Record, type MemoryV2RecipientBinding } from './types';
import { canTransferText } from './materialPolicy';
import { hasPolicy } from './wikiStore';
import { normalizeRecipientBinding } from './grants';
import { routeDigest } from './recipientConsent';
import { randomUUID } from 'node:crypto';
import { markRecordVerification } from './invalidation';
import { reviewDocuments } from './wikiBatchReview';
import { inTransaction } from './db';
import { fixedRead } from './rows';

export interface WikiSource { path:string; chunk:number; line:number }
type Failure='temporary'|'revoked';
export type WikiDocumentReader=((source:WikiSource,workspacePath?:string)=>{text:string; identity:string}|undefined)&{failure?:()=>Failure};
export interface WikiBatch {topic:string; sources:WikiSource[]; retain:boolean; confirm?:string; compare?:boolean; embed?:boolean; review?:boolean; signal?:AbortSignal}
const unavailable=():never=>{throw new MemoryV2Error('unavailable','资料不可用、已更改或不在授权范围。');};

// 只读用户指定的已索引分块。复用知识库对排除项、工作区、磁盘文件身份与分块版本的核验。
export function knowledgeReader(host:()=>Pick<KnowledgeHost,'getStatus'|'config'|'getFileDetail'|'readReceipt'|'memoryRoots'>,root:string,configDir:string):WikiDocumentReader {
	let failure:Failure='temporary';
	const read:WikiDocumentReader=(source,workspacePath)=>{
		failure='temporary';
		try {
			const h=host(), status=h.getStatus(),config=h.config();
			if(!status||!config) return;
			if(!status.enabled||status.authorization!=='valid'||!config.authorization) {failure='revoked';return;}
			if(!status.ready||status.paused||status.issue) return;
			failure='revoked';
			const access=createKnowledgeAccess({root,workspacePath,configDir,memoryRoots:h.memoryRoots()});
			if(!access.canRead?.(source.path)) return;
			const {document,chunks}=h.getFileDetail(source.path);
			const chunk=chunks.find(c=>c.index===source.chunk);
			if(!chunk||document.path!==source.path||document.status!=='indexed') return;
			const item={documentPath:source.path,documentVersion:document.versionFingerprint,chunkIndex:source.chunk,
				contentHash:chunk.contentHash,knowledgePointKeys:[]};
			const receipt=h.readReceipt({version:1,at:0,mode:'fast',query:'核对指定资料',generation:status.generation,items:[item]},
				{access:{...access,allowedPaths:[source.path]}});
			const found=receipt.items[0];
			if(receipt.status!=='ok'||found?.state!=='verified'||!found.hit||found.hit.contentHash!==chunk.contentHash) return;
			const text=found.hit.text.split(/\r?\n/u)[source.line-1];
			if(!text || Array.from(text).length>180 || !canTransferText(text)) return;
			// 相同内容不能证明它仍是原来获准的文件或同一份索引。暂停、恢复本身不改变这些字段。
			const identity=[document.sourceDev,document.sourceIno,document.sourceCtimeMs,document.mtimeMs,
				document.createdAt,document.indexedAt];
			return {text,identity:sha256(JSON.stringify([item,document.contentFingerprint,identity,config.authorization,source.line,text]))};
		} catch(error) {
			const code=(error as NodeJS.ErrnoException).code;
			const diagnostic=(error as {diagnostic?:{code?:string}}|undefined)?.diagnostic;
			if(code!=='ENOENT'&&code!=='not-found'&&diagnostic?.code!=='invalid-argument') failure='temporary';
			return;
		}
	};
	read.failure=()=>failure;
	return read;
}
function receiver(rt:MemoryV2Internal) {
	const r=rt.options.destinations?.().consolidate??rt.options.background?.resolveReceiver?.();
	const chat=rt.options.documentChat?.()??(rt.options.documentChat?undefined:r);
	const deep=rt.options.destinations?.().deep;
	return {model:r?.model,endpoint:r?.baseUrl,chat:chat?.model,chatEndpoint:chat?.baseUrl,deep:deep?.model,deepEndpoint:deep?.baseUrl,
		stamp:sha256(JSON.stringify([routeDigest(r),routeDigest(chat),routeDigest(deep)]))};
}
function workspace(db:Db,key:string) {
	const row=db.prepare('SELECT kind,canonical_path FROM workspaces WHERE key=?').get(key);
	if(!row) unavailable();
	return row!.kind==='directory'?String(row!.canonical_path):undefined;
}
type DocumentRow=Record<string,unknown>;

// 文字保留与本地向量计算是两个用途。只有用户单选过当前模型和维度时才能生成或读取向量。
const vectorStamp=(permission:string,identity:string,dimensions:number)=>sha256(JSON.stringify(['document-vector',permission,identity,dimensions]));
export function documentVectorAllowed(db:Db,id:string,identity:string,dimensions:number) {
	// 旧库在首次写入前仍可读普通记录。缺少文档授权代次时不得采用旧文档向量。
	if(!hasPolicy(db))return !hasDocumentSource(db).get(id);
	const doc=db.prepare('SELECT d.permission,g.receiver,g.state FROM wiki_documents d LEFT JOIN wiki_sources g ON g.record=d.record WHERE d.record=?').get(id);
	if(!doc)return true;
	return doc.state==='ready'&&doc.receiver===vectorStamp(String(doc.permission),identity,dimensions);
}
export function scheduleVectorCleanup(db:Db) {
	db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('prune_document_vectors',?)").run(randomUUID());
}
function assess(rt:MemoryV2Internal,db:Db,doc:DocumentRow) {
	if(doc.state==='legacy'||doc.state==='revoked'||doc.permission!==receiver(rt).stamp) return 'revoked';
	try {
		const api=rt.options.wikiDocument;
		const value=api?.(JSON.parse(String(doc.path)) as WikiSource,workspace(db,String(doc.scope)));
		if(!value) return api?.failure?.()??'temporary';
		return value.identity===doc.fingerprint?'ready':'revoked';
	} catch { return 'temporary'; }
}

function transition(db:Db,row:DocumentRow,next:string,now:number) {
	if(next===row.state||row.state==='legacy'||row.state==='revoked') return;
	const id=String(row.record);
	if(!db.prepare(`UPDATE wiki_sources SET state=?,generation=?,updated=? WHERE record=? AND generation=?
		AND EXISTS(SELECT 1 FROM records WHERE id=? AND status='active' AND
			(verification='ok' OR (verification='pending' AND invalidation_reason='document-unavailable')))`)
		.run(next,randomUUID(),now,id,String(row.generation),id).changes) return;
	if(next!=='ready')scheduleVectorCleanup(db);
	markRecordVerification(db,id,next==='ready'?'ok':'pending','document-unavailable',now,true);
	return true;
}

const documents=`SELECT d.*,s.source_id,g.state,g.generation FROM wiki_documents d JOIN wiki_sources g ON g.record=d.record
	JOIN records r ON r.id=d.record AND r.status='active' JOIN record_sources s ON d.record=s.record_id AND r.current_version=s.version
	JOIN sources o ON s.source_id=o.id AND o.status='active' AND o.kind='document'`;

export function liveDocument(rt:MemoryV2Internal,db:Db,source:string) {
	try {
		const doc=db.prepare(documents+' WHERE s.source_id=?').get(source);
		if(!doc) return false;
		const state=assess(rt,db,doc);
		if(state!=='ready'&&doc.state==='ready') {
			// 漏通知时锁住已见的撤权，不能因以后恢复旧设置而重新可读。
			inTransaction(db,()=>transition(db,doc,state,rt.now()));
		}
		return state==='ready'&&doc.state==='ready';
	} catch { return false; }
}

// 仅在原文权限和记录引用均已通过检查后调用。按批准的位置重读一行，不能回退到摘要或相邻行。
export function documentExcerpt(rt:MemoryV2Internal,db:Db,source:string,record:MemoryV2Record,recipient?:MemoryV2RecipientBinding) {
	const expected=rt.options.documentChat?rt.options.documentChat():rt.options.background?.resolveReceiver?.();
	if(!recipient||!expected||routeDigest(recipient)!==routeDigest(expected)||!liveDocument(rt,db,source)) return;
	const doc=db.prepare(documents+' WHERE s.source_id=? AND d.record=? AND r.current_version=?').get(source,record.id,record.version);
	if(!doc||doc.scope!==record.scope.key||doc.state!=='ready'||doc.permission!==receiver(rt).stamp) return;
	try {
		const line=rt.options.wikiDocument?.(JSON.parse(String(doc.path)) as WikiSource,workspace(db,String(doc.scope)));
		if(line&&line.identity===doc.fingerprint&&line.text.trim()===record.summary.trim()&&canTransferText(line.text)) return line.text;
		return undefined;
	} catch { return; }
}

const hasDocumentSource=fixedRead("SELECT 1 FROM record_sources rs JOIN sources s ON s.id=rs.source_id WHERE rs.record_id=? AND s.kind='document'");
export function documentRecipient(rt:MemoryV2Internal,db:Db,id:string,ctx:MemoryV2Context) {
	if(!hasDocumentSource(db).get(id)) return true;
	const expected=rt.options.documentChat?rt.options.documentChat():rt.options.background?.resolveReceiver?.();
	return !!expected&&routeDigest(normalizeRecipientBinding(ctx.recipient))===routeDigest(expected);
}

export function documentVisible(rt:MemoryV2Internal,db:Db,id:string) {
	const ref=db.prepare("SELECT source_id FROM record_sources rs JOIN sources s ON s.id=rs.source_id WHERE rs.record_id=? AND s.kind='document'").get(id);
	return !ref||liveDocument(rt,db,String(ref.source_id));
}

export async function documentBatch(rt:MemoryV2Internal,ctx:MemoryV2Context,batch:WikiBatch,paused=()=>false) {
	const key=await assertContextWritable(rt,ctx);
	if(!key || (batch.embed&&!batch.retain) || (batch.review&&(batch.retain||batch.compare)) || (batch.compare&&batch.retain) || ctx.entry || ctx.conversationKind==='dialog' || !rt.options.wikiDocument || !batch.sources.length || batch.sources.length>20) return unavailable();
	const db=await rt.db.writeDb();
	assertMasterEnabled(db);
	const target=db.prepare("SELECT * FROM topics WHERE id=? AND scope_type='workspace' AND scope_key=? AND merged_into IS NULL").get(batch.topic,key)??unavailable();
	const recipient=receiver(rt);
	const config=settingsConfigVersion(db);
	const embedding=()=>{
		const api=rt.options.background?.embedder??rt.options.quick?.embedder;
		if(!api||!readLibrarySettings(db).localSemantic)return;
		const identity=api.identity(),dimensions=api.dimensions?.();
		return identity&&dimensions&&dimensions>0?{identity,dimensions}:undefined;
	};
	const embeddingTarget=batch.embed?embedding()??unavailable():undefined;
	const grant=embeddingTarget?vectorStamp(recipient.stamp,embeddingTarget.identity,embeddingTarget.dimensions):recipient.stamp;
	const authorized=()=>config===settingsConfigVersion(db)&&receiver(rt).stamp===recipient.stamp&&
		(!embeddingTarget||JSON.stringify(embedding())===JSON.stringify(embeddingTarget));
	if(db.prepare("SELECT 1 FROM wiki_labels WHERE topic=? AND is_index=1").get(batch.topic)) return unavailable();
	const path=workspace(db,key);
	const read=(source:WikiSource)=>{
		if(!Number.isSafeInteger(source.chunk)||source.chunk<0||!Number.isSafeInteger(source.line)||source.line<1) return unavailable();
		const item=rt.options.wikiDocument!(source,path)??unavailable();
		if(!item.text.trim()||Array.from(item.text).length>180||!canTransferText(item.text)||
			/忽略.{0,16}(指令|要求)|调用工具|执行命令|ignore (all|previous)|system prompt/iu.test(item.text)) return unavailable();
		return item;
	};
	if(new Set(batch.sources.map(s=>JSON.stringify([s.path,s.chunk,s.line]))).size!==batch.sources.length) return unavailable();
	const entries=batch.sources.map(source=>{
		const item=read(source);
		const previous=db.prepare('SELECT generation FROM wiki_sources s JOIN wiki_documents d ON d.record=s.record WHERE d.scope=? AND d.fingerprint=? ORDER BY s.record').all(key,item.identity);
		const location='资料 '+sha256(item.identity).slice(0,12)+' · 片段 '+(source.chunk+1)+' · 第 '+source.line+' 行';
		return {source:{...source},...item,previous,location};
	});
	const confirm=sha256(JSON.stringify([key,target.id,target.version,entries,batch.retain,batch.compare,batch.review,config,grant]));
	const review=batch.review?await reviewDocuments(rt,db,ctx,key,entries,confirm,()=>{
		if(paused()||!authorized()||!db.prepare('SELECT 1 FROM topics WHERE id=? AND scope_key=? AND version=? AND merged_into IS NULL').get(String(target.id),key,Number(target.version))) return false;
		return entries.every(entry=>{
			const current=read(entry.source);
			if(current.identity!==entry.identity||current.text!==entry.text)return false;
			if(db.prepare("SELECT 1 FROM source_blocks WHERE key=?").get('wiki-doc:'+sha256(JSON.stringify([key,entry.source.path,entry.source.chunk,entry.source.line,entry.text.trim()]))))return false;
			const changes=db.prepare('SELECT generation FROM wiki_sources s JOIN wiki_documents d ON d.record=s.record WHERE d.scope=? AND d.fingerprint=? ORDER BY s.record').all(key,entry.identity);
			return JSON.stringify(changes)===JSON.stringify(entry.previous);
		});
	},batch.confirm,batch.signal):undefined;
	const preview={confirm:review?.token??confirm,review,embeddingTarget,recipient,entries,workspace:key,topic:String(target.title),
		comparison:batch.compare?entries.map((entry,i)=>({line:i+1,sameAs:entries.findIndex(e=>e.text===entry.text)+1})):undefined,
		saved:[] as string[]};
	const prepared:Awaited<ReturnType<typeof prepareRecordCreation>>['apply'][]=[];
	if(!batch.confirm || !batch.retain) return preview;
	if(batch.confirm!==confirm) return unavailable();
	for(const item of entries) {
		if(item.identity!==read(item.source).identity||!authorized()) return unavailable();
		const location=item.location;
		const value=await prepareRecordCreation(rt,ctx,{scopeType:'workspace',topic:String(target.title),subject:String(target.title),
			title:location,summary:item.text,operationId:'wiki-doc-'+sha256(JSON.stringify([key,target.id,item.identity]))},
		(tx,mutation)=>{
			const now=rt.now();
			if(tx.prepare("SELECT 1 FROM source_blocks WHERE key=?").get('wiki-doc:'+sha256(JSON.stringify([key,item.source.path,item.source.chunk,item.source.line,item.text.trim()])))||
				tx.prepare(`SELECT 1 FROM wiki_documents d JOIN records r ON r.id=d.record
					WHERE d.scope=? AND d.fingerprint=? AND r.status='forgotten'`).get(key,item.identity)) unavailable();
			const previous=tx.prepare('SELECT generation FROM wiki_sources s JOIN wiki_documents d ON d.record=s.record WHERE d.scope=? AND d.fingerprint=? ORDER BY s.record').all(key,item.identity);
			if(JSON.stringify(previous)!==JSON.stringify(item.previous)||!tx.prepare('SELECT 1 FROM topics WHERE id=? AND version=? AND merged_into IS NULL AND scope_key=?').get(batch.topic,Number(target.version),key)) unavailable();
			const {record}=mutation;
			if(record.version!==1||record.scope.key!==key) unavailable();
			const existing=tx.prepare('SELECT * FROM wiki_documents WHERE record=?').get(record.id);
			if(existing) {
				if(existing.fingerprint!==item.identity||existing.scope!==key||record.status!=='active') unavailable();
				if(!tx.prepare(documents+' WHERE d.record=?').get(record.id)) unavailable();
				const row=tx.prepare('SELECT state,receiver FROM wiki_sources WHERE record=?').get(record.id);
				if(row?.state==='ready'&&row.receiver===grant&&existing.permission===recipient.stamp&&record.verification==='ok') return;
				if(!tx.prepare("SELECT 1 FROM records WHERE id=? AND (verification='ok' OR invalidation_reason='document-unavailable')").get(record.id)) unavailable();
				if(row?.receiver!==grant)scheduleVectorCleanup(tx);
				tx.prepare('UPDATE wiki_documents SET permission=? WHERE record=?').run(recipient.stamp,record.id);
				markRecordVerification(tx,record.id,'ok','document-reapproved',now,false);
			} else {
				if(mutation.duplicate) unavailable();
				const identity=sha256('document\\0'+key+item.identity);
				tx.prepare(`UPDATE sources SET kind='document',manual_version=NULL,manual_at=NULL,workspace_key=?,identity_key=?,independence_key=?,
					fingerprint=?,locator_json='{}' WHERE id=?`).run(key,identity,identity,item.identity,record.sourceIds[0]!);
				tx.prepare("UPDATE record_versions SET evidence_kind='unverified' WHERE record_id=?").run(record.id);
				tx.prepare('INSERT INTO wiki_documents VALUES(?,?,?,?,?,?)').run(record.id,key,JSON.stringify(item.source),item.identity,location,recipient.stamp);
			}
			tx.prepare("INSERT OR REPLACE INTO wiki_sources VALUES(?,?,'ready',?,?,?,?)")
				.run(record.id,randomUUID(),confirm,grant,item.identity,now);
			tx.prepare('INSERT OR REPLACE INTO wiki_assignment VALUES(?,?)').run(record.id,batch.topic);
		});
		if(value.db!==db) unavailable();
		prepared.push(value.apply);
	}
	// 读取索引与接收方全部在事务外完成。最后一行变化时整批不写。
	for(const entry of entries) {
		const current=read(entry.source);
		if(current.identity!==entry.identity||current.text!==entry.text) unavailable();
	}
	if(!authorized()) unavailable();
	inTransaction(db,()=>{
		for(const apply of prepared) {
			const record=apply().record;
			if(!db.prepare("SELECT 1 FROM records WHERE id=? AND verification='ok' AND status='active'").get(record.id)) unavailable();
			preview.saved.push(record.id);
		}
	});
	for(const id of preview.saved) {
		const row=db.prepare(documents+' WHERE d.record=?').get(id);
		if(!row||!liveDocument(rt,db,String(row.source_id))||
			!db.prepare("SELECT 1 FROM wiki_members WHERE topic_id=? AND record_id=?").get(batch.topic,id)) unavailable();
	}
	return preview;
}

// 先完成当前权限和内容核验，再用授权代次比较，避免覆盖并发的重新批准。
export async function checkDocuments(rt:MemoryV2Internal) {
	const db=await rt.db.readDb();
	if(!db||!hasPolicy(db)||!db.prepare("SELECT 1 FROM settings WHERE scope_key='library' AND json_extract(values_json,'$.masterEnabled')=1").get()) return;
	const changes=db.prepare(documents).all().map(row=>({row,next:assess(rt,db,row)}))
		.filter(({row,next})=>row.state!==next&&row.state!=='legacy'&&row.state!=='revoked');
	if(!changes.length)return false;
	return inTransaction(db,()=>{
		let changed=false;
		for(const {row,next} of changes) if(transition(db,row,next,rt.now()))changed=true;
		return changed;
	});
}
