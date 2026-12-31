import { randomUUID } from 'node:crypto';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { MemoryV2QuickPrepareInput,MemoryV2SelectionItem } from './quickTypes';
import type { ResidentSheet } from './resident';
import { sha256 } from './scope';
import { escapeSerializedJson } from './budget';

export type ViewInput=Pick<MemoryV2QuickPrepareInput,'instruction'|'grant'|'steeringTexts'> & {
	offset?:number;limit?:number;marker?:string;
};
export const pageMarker=/^<!--scribe-resident:([a-f0-9-]{36})-->$/u;
const signature=(ref:MemoryV2SelectionItem)=>[ref.recordId,ref.version,...ref.sourceFingerprints].join('/');
const revision=(rows:MemoryV2SelectionItem[])=>sha256(JSON.stringify(rows.map(signature).sort()));

export function saveDeliveredView(db:Db,key:string,refs:MemoryV2SelectionItem[],sent:number,pages:string[],now:number) {
	const remember=db.prepare('INSERT OR IGNORE INTO delivered_lines VALUES(?,?)');
	// 热度和重试都不改变已建立的页序。内容变化在下一次主动读取时显式刷新。
	db.prepare('INSERT OR IGNORE INTO task_views VALUES(?,?,?,?)').run(key,JSON.stringify(refs),sent,now);
	for(const ref of refs.slice(0,sent)) remember.run(key,signature(ref));
	for(const marker of pages) {
		const id=pageMarker.exec(marker)?.[1];
		const page=id?db.prepare('SELECT items FROM read_pages WHERE id=? AND binding=?').get(id,key):undefined;
		if(page) for(const ref of JSON.parse(String(page.items)) as MemoryV2SelectionItem[]) remember.run(key,signature(ref));
	}
}

function view(sheet:ResidentSheet) {
	return [...sheet.rules,...sheet.topics].map((c,order)=>({recordId:c.recordId,alias:c.id,scope:c.scope,version:c.version,sourceFingerprints:c.sourceFingerprints,order}));
}

export function issuePage(db:Db,key:string,input:ViewInput,sheet:ResidentSheet,now:number) {
	const saved=db.prepare('SELECT * FROM task_views WHERE binding=?').get(key);
	if(!saved) throw new Error('本任务没有可续读的记忆视图。');
	const old=JSON.parse(String(saved.items)) as MemoryV2SelectionItem[];
	const rows=view(sheet);
	const byKey=new Map(rows.map(r=>[signature(r),r]));
	const refreshed=rows.length!==old.length||old.some(r=>!byKey.has(signature(r)));
	const delivered=new Set(db.prepare('SELECT signature FROM delivered_lines WHERE binding=?').all(key).map(r=>String(r.signature)));
	const sent=rows.filter(r=>delivered.has(signature(r)));
	const known=new Set(sent.map(signature));
	const ordered=refreshed?[...sent,...rows.filter(r=>!known.has(signature(r)))]:old;
	const offset=refreshed?sent.length:Math.max(0,(input.offset??1)-1);
	if(offset>ordered.length || !Number.isSafeInteger(offset) || input.limit!==undefined &&
		(!Number.isSafeInteger(input.limit) || input.limit<1)) throw new Error('无效的记忆页范围。');
	const page=ordered.slice(offset,offset+Math.min(100,input.limit??40));
	const id=randomUUID();
	if(refreshed) db.prepare('UPDATE task_views SET items=?,sent=?,updated=? WHERE binding=?').run(JSON.stringify(ordered),sent.length,now,key);
	db.prepare('INSERT INTO read_pages VALUES(?,?,?,?,?,?,?)').run(id,key,offset,JSON.stringify(page),Math.max(0,ordered.length-offset-page.length),Number(refreshed),revision(rows));
	return '<!--scribe-resident:'+id+'-->';
}

export function projectPage(db:Db,key:string,marker:string,sheet:ResidentSheet) {
	const id=pageMarker.exec(marker)?.[1];
	const row=id?db.prepare('SELECT * FROM read_pages WHERE id=? AND binding=?').get(id,key):undefined;
	if(!row||row.revision!==revision(view(sheet))) throw new Error('记忆页已失效。');
	const refs=JSON.parse(String(row.items)) as MemoryV2SelectionItem[];
	const cards=[...sheet.rules,...sheet.topics];
	const byKey=new Map(view(sheet).map((r,i)=>[signature(r),cards[i]!]));
	const lines=refs.map((ref,i)=>{
		const card=byKey.get(signature(ref));
		if(!card) throw new Error('记忆页已失效。');
		return (Number(row.offset)+i+1)+' '+(card.id.startsWith('R')?'个人铁律':'主题目录')+'｜'+escapeSerializedJson(card.text);
	});
	if(row.refreshed) lines.unshift('记忆已刷新，从当前有效的未读内容继续。');
	lines.push(row.remaining?'下一未读行 '+(Number(row.offset)+refs.length+1):'当前可见的记忆已读完。');
	return lines.join('\n');
}
