import { createKnowledgeAccess } from '../knowledge/chatAccess';
import type { KnowledgeHost } from '../knowledgeHost';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import { prepareRecordCreation } from './recordWrite';
import { assertContextWritable, assertMasterEnabled, type MemoryV2Internal } from './internal';
import { sha256 } from './scope';
import { MemoryV2Error, type MemoryV2Context } from './types';
import { canTransferText } from './materialPolicy';
import { wikiReady } from './wikiStore';
import { markRecordVerification } from './invalidation';
import { inTransaction } from './db';

export interface WikiSource { path:string; chunk:number; line:number }
export type WikiDocumentReader=(source:WikiSource,workspacePath?:string)=>{text:string; identity:string}|undefined;
export interface WikiBatch {topic:string; sources:WikiSource[]; retain:boolean; confirm?:string}
const unavailable=():never=>{throw new MemoryV2Error('unavailable','资料不可用、已更改或不在授权范围。');};

// 只读用户指定的已索引分块。复用知识库对排除项、工作区、磁盘文件身份与分块版本的核验。
export function knowledgeReader(host:()=>Pick<KnowledgeHost,'getStatus'|'config'|'getFileDetail'|'readReceipt'|'memoryRoots'>,root:string,configDir:string):WikiDocumentReader {
	return (source,workspacePath)=>{
		try {
			const h=host(), status=h.getStatus(),config=h.config();
			if(!status?.enabled||!status.ready||status.paused||status.issue||status.authorization!=='valid'||!config?.authorization) return;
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
			const text=found.hit.text.split(/\r?\n/u)[source.line-1]?.trim();
			if(!text || Array.from(text).length>180 || !canTransferText(text)) return;
			return {text,identity:sha256(JSON.stringify([item,document.contentFingerprint,config.authorization,source.line,text]))};
		} catch { return; }
	};
}
function receiver(rt:MemoryV2Internal) {
	const r=rt.options.destinations?.().consolidate??rt.options.background?.resolveReceiver?.();
	return {model:r?.model,endpoint:r?.baseUrl,stamp:sha256(JSON.stringify(r??null))};
}
function workspace(db:Db,key:string) {
	const row=db.prepare('SELECT kind,canonical_path FROM workspaces WHERE key=?').get(key);
	if(!row) unavailable();
	return row!.kind==='directory'?String(row!.canonical_path):undefined;
}
export function liveDocument(rt:MemoryV2Internal,db:Db,source:string) {
	try {
		const doc=db.prepare(`SELECT d.* FROM wiki_documents d JOIN record_sources s ON d.record=s.record_id WHERE s.source_id=?`).get(source);
		if(!doc || doc.permission!==receiver(rt).stamp) return false;
		const request=JSON.parse(String(doc.path)) as WikiSource;
		return rt.options.wikiDocument?.(request,workspace(db,String(doc.scope)))?.identity===doc.fingerprint;
	} catch { return false; }
}

export async function documentBatch(rt:MemoryV2Internal,ctx:MemoryV2Context,batch:WikiBatch) {
	const key=await assertContextWritable(rt,ctx);
	if(!key || ctx.entry || ctx.conversationKind==='dialog' || !rt.options.wikiDocument || !batch.sources.length || batch.sources.length>20) return unavailable();
	const db=await rt.db.writeDb();
	assertMasterEnabled(db);
	const target=db.prepare("SELECT * FROM topics WHERE id=? AND scope_type='workspace' AND scope_key=? AND merged_into IS NULL").get(batch.topic,key)??unavailable();
	const recipient=receiver(rt);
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
	const entries=batch.sources.map(source=>({source,...read(source)}));
	const confirm=sha256(JSON.stringify([key,target.id,target.version,entries,batch.retain,recipient.stamp]));
	const preview={confirm,recipient,entries,saved:[] as string[]};
	const prepared:Awaited<ReturnType<typeof prepareRecordCreation>>['apply'][]=[];
	if(!batch.confirm || !batch.retain) return preview;
	if(batch.confirm!==confirm) return unavailable();
	for(const item of entries) {
		if(item.identity!==read(item.source).identity||recipient.stamp!==receiver(rt).stamp) return unavailable();
		const location='资料片段 '+(item.source.chunk+1)+' · 第 '+item.source.line+' 行';
		const value=await prepareRecordCreation(rt,ctx,{scopeType:'workspace',topic:String(target.title),subject:String(target.title),
			title:location,summary:item.text,operationId:'wiki-doc-'+sha256(JSON.stringify([key,target.id,item.identity,recipient.stamp]))},
		(tx,mutation)=>{
			if(item.identity!==read(item.source).identity || recipient.stamp!==receiver(rt).stamp ||
				!tx.prepare('SELECT 1 FROM topics WHERE id=? AND version=? AND merged_into IS NULL AND scope_key=?').get(batch.topic,Number(target.version),key)) unavailable();
			const {record}=mutation;
			if(record.version!==1||record.scope.key!==key) unavailable();
			const existing=tx.prepare('SELECT * FROM wiki_documents WHERE record=?').get(record.id);
			if(existing) {
				if(existing.fingerprint!==item.identity||existing.permission!==recipient.stamp) unavailable();
				return;
			}
			if(mutation.duplicate) unavailable();
			const identity=sha256('document\\0'+key+item.identity);
			tx.prepare(`UPDATE sources SET kind='document',manual_version=NULL,manual_at=NULL,workspace_key=?,identity_key=?,independence_key=?,
				fingerprint=?,locator_json='{}' WHERE id=?`).run(key,identity,identity,item.identity,record.sourceIds[0]!);
			tx.prepare("UPDATE record_versions SET evidence_kind='unverified' WHERE record_id=?").run(record.id);
			tx.prepare('INSERT INTO wiki_documents VALUES(?,?,?,?,?,?)').run(record.id,key,JSON.stringify(item.source),item.identity,location,recipient.stamp);
			tx.prepare('INSERT OR REPLACE INTO wiki_assignment VALUES(?,?)').run(record.id,batch.topic);
		});
		if(value.db!==db) unavailable();
		prepared.push(value.apply);
	}
	return inTransaction(db,()=>{
		for(const apply of prepared) preview.saved.push(apply().record.id);
		return preview;
	});
}

export function invalidateDocument(db:Db,source:string,now:number) {
	if(!db.prepare("UPDATE sources SET status='changed' WHERE id=? AND kind='document' AND status='active'").run(source).changes) return;
	for(const r of db.prepare(`SELECT s.record_id FROM record_sources s JOIN records r ON r.id=s.record_id AND r.current_version=s.version
		WHERE s.source_id=?`).all(source)) markRecordVerification(db,String(r.record_id),'invalid','source-changed',now,true);
}

// 来源改变时传播失效。错过通知时检索及最终投递仍重新核对。
export async function checkDocuments(rt:MemoryV2Internal) {
	const db=await rt.db.readDb();
	if(!db||!wikiReady(db) || !db.prepare("SELECT 1 FROM settings WHERE scope_key='library' AND json_extract(values_json,'$.masterEnabled')=1").get()) return;
	const obsolete=db.prepare(`SELECT s.id FROM sources s WHERE kind='document' AND status='active'`).all()
		.filter(r=>!liveDocument(rt,db,String(r.id)));
	if(obsolete.length) inTransaction(db,()=>{
		for(const r of obsolete) invalidateDocument(db,String(r.id),rt.now());
	});
}
