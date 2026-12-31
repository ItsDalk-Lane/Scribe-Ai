import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { WikiOutput } from './backgroundContract';
import { sha256 } from './scope';
import { wikiRule } from './wikiEvidence';

// 唯一正文继续保存在 derived_items。成员、关系、工作进度只存引用或受控的审核信息。
export const wikiSchema = `
CREATE TABLE wiki_revision(topic TEXT PRIMARY KEY, page TEXT UNIQUE NOT NULL, rule TEXT NOT NULL,
	digest TEXT NOT NULL, serial INTEGER NOT NULL, strategy TEXT NOT NULL);
CREATE TABLE wiki_proofs(topic TEXT NOT NULL, position INTEGER NOT NULL, record TEXT NOT NULL, version INTEGER NOT NULL, method TEXT NOT NULL,
	PRIMARY KEY(topic,position,record));
CREATE INDEX wiki_proof_by_record ON wiki_proofs(record,version);
CREATE TABLE wiki_refs(topic TEXT NOT NULL, record TEXT NOT NULL, version INTEGER NOT NULL, manual INTEGER NOT NULL,
	PRIMARY KEY(topic,record));
CREATE INDEX wiki_ref_by_record ON wiki_refs(record);
CREATE VIEW wiki_members AS SELECT * FROM members UNION SELECT record,topic,version FROM wiki_refs;
CREATE TABLE wiki_links(src TEXT NOT NULL, dst TEXT NOT NULL, kind TEXT NOT NULL, proof TEXT, manual INTEGER NOT NULL,
	PRIMARY KEY(src,dst,kind), CHECK(src<>dst));
CREATE TABLE wiki_unlinked(a TEXT NOT NULL,b TEXT NOT NULL,PRIMARY KEY(a,b));
CREATE INDEX wiki_incoming ON wiki_links(dst);
CREATE TABLE wiki_labels(topic TEXT PRIMARY KEY, pinned INTEGER NOT NULL DEFAULT 0, category TEXT, is_index INTEGER DEFAULT 0);
CREATE TABLE wiki_assignment(record TEXT PRIMARY KEY, topic TEXT NOT NULL);
CREATE TABLE wiki_gaps(topic TEXT NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL, attempted TEXT, solution TEXT,
	PRIMARY KEY(topic,question));
CREATE TABLE wiki_outline(topic TEXT NOT NULL, position INTEGER NOT NULL, record TEXT NOT NULL, version INTEGER NOT NULL,
	PRIMARY KEY(topic,position,record));
CREATE INDEX wiki_outline_record ON wiki_outline(record);
CREATE TABLE wiki_log(topic TEXT NOT NULL, serial INTEGER NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL, inputs TEXT NOT NULL,
	PRIMARY KEY(topic,serial));
CREATE TABLE wiki_review(topic TEXT NOT NULL, key TEXT NOT NULL, state TEXT NOT NULL, proposal TEXT, PRIMARY KEY(topic,key));
CREATE TABLE wiki_rejected(topic TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(topic,digest));
CREATE TABLE wiki_actions(id TEXT PRIMARY KEY, scope TEXT NOT NULL, after_hash TEXT NOT NULL, previous TEXT NOT NULL);
CREATE TABLE wiki_documents(record TEXT PRIMARY KEY, scope TEXT NOT NULL, path TEXT NOT NULL, fingerprint TEXT NOT NULL,
	location TEXT NOT NULL, permission TEXT NOT NULL);
CREATE INDEX wiki_document_by_path ON wiki_documents(path);
CREATE TRIGGER wiki_invalidate AFTER UPDATE OF status ON derived_items WHEN NEW.kind='wiki' AND NEW.status<>'valid' BEGIN
	DELETE FROM wiki_proofs WHERE topic IN (SELECT topic FROM wiki_revision WHERE page=NEW.id);
	DELETE FROM wiki_revision WHERE page=NEW.id;
END;
CREATE TRIGGER wiki_remove AFTER DELETE ON topics BEGIN
	DELETE FROM wiki_links WHERE src=OLD.id OR dst=OLD.id;
	DELETE FROM wiki_unlinked WHERE a=OLD.id OR b=OLD.id;
	DELETE FROM wiki_refs WHERE topic=OLD.id;
	DELETE FROM wiki_labels WHERE topic=OLD.id;
	DELETE FROM wiki_assignment WHERE topic=OLD.id;
	DELETE FROM wiki_gaps WHERE topic=OLD.id;
	DELETE FROM wiki_review WHERE topic=OLD.id;
	DELETE FROM wiki_rejected WHERE topic=OLD.id;
	DELETE FROM wiki_outline WHERE topic=OLD.id;
	DELETE FROM wiki_proofs WHERE topic=OLD.id;
	DELETE FROM wiki_revision WHERE topic=OLD.id;
	DELETE FROM wiki_log WHERE topic=OLD.id;
END;
`;

export const wikiReady = (db: Db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='wiki_revision' AND type='table'").get();
export const pageKey = (id: string) => 'wiki-' + id;
export const membership = (db: Db) => wikiReady(db) ? 'wiki_members' : 'members';
export const memberVersions = (db: Db, id: string) => db.prepare('SELECT record_id,version FROM ' + membership(db)
	+ ' WHERE topic_id=? ORDER BY record_id').all(id);
export const inputDigest = (db: Db, id: string) => sha256(JSON.stringify(memberVersions(db,id).map(m=>[m.record_id,m.version])));
export const rejectedKey = (text:string, ids:string[], versions:Map<string,number>) =>
	sha256(JSON.stringify([text,ids.slice().sort().map(id=>[id,versions.get(id)])]));

export function logRevision(db: Db, id: string, result: string, now: number) {
	const serial = Number(db.prepare('SELECT coalesce(max(serial),0)+1 AS n FROM wiki_log WHERE topic=?').get(id)!.n);
	db.prepare('INSERT INTO wiki_log VALUES(?,?,?,?,?)').run(id,serial,now,result,inputDigest(db,id));
	db.prepare('DELETE FROM wiki_log WHERE topic=? AND serial<=?').run(id,serial-32);
	return serial;
}

export function retire(db:Db,id:string,now:number,reason:string) {
	if (!wikiReady(db)) return;
	db.prepare("UPDATE derived_items SET status='invalid',content=NULL,invalidated_at=?,reason=? WHERE id=? AND kind='wiki' AND status='valid'")
		.run(now,reason,pageKey(id));
	db.prepare("DELETE FROM wiki_links WHERE (src=? OR dst=?) AND manual=0").run(id,id);
	if (reason==='inputs') {
		db.prepare('DELETE FROM wiki_review WHERE topic=? AND state=?').run(id,'pending');
		db.prepare("UPDATE wiki_gaps SET state='waiting',attempted=NULL,solution=NULL WHERE topic=?").run(id);
	}
}

export function recordRevision(db:Db,id:string,content:string,page:WikiOutput,versions:Map<string,number>,now:number,strategy:string,reviewed:ReadonlySet<string>) {
	const serial = logRevision(db,id,'published',now);
	db.prepare('DELETE FROM wiki_outline WHERE topic=?').run(id);
	const outline=db.prepare('INSERT INTO wiki_outline VALUES(?,?,?,?)');
	const proofs = db.prepare('INSERT INTO wiki_proofs VALUES(?,?,?,?,?)');
	db.prepare('DELETE FROM wiki_proofs WHERE topic=?').run(id);
	[...page.summary,...page.timeline].forEach((c,i)=>{
		for(const record of c.ids) {
			proofs.run(id,i,record,versions.get(record)!,reviewed.has(c.text)?'review':'exact');
			if(i<page.summary.length) outline.run(id,i,record,versions.get(record)!);
		}
	});
	db.prepare('INSERT OR REPLACE INTO wiki_revision VALUES(?,?,?,?,?,?)').run(id,pageKey(id),wikiRule,sha256(content),serial,strategy);
}

export function currentWiki(db:Db,id:string) {
	if(!wikiReady(db)) return;
	const row=db.prepare(`SELECT d.content,w.digest,w.serial,w.strategy FROM wiki_revision w
		JOIN derived_items d ON d.id=w.page JOIN topics t ON t.id=w.topic
		WHERE w.topic=? AND w.rule=? AND d.kind='wiki' AND d.status='valid' AND d.scope_type=t.scope_type AND d.scope_key=t.scope_key`).get(id,wikiRule);
	if(typeof row?.content!=='string'||sha256(row.content)!==row.digest) return;
	const refs=db.prepare('SELECT record_id,version FROM derived_inputs WHERE derived_id=? ORDER BY record_id').all(pageKey(id));
	if(!refs.length||JSON.stringify(refs)!==JSON.stringify(memberVersions(db,id))) return;
	const page=JSON.parse(row.content) as WikiOutput;
	const proof=db.prepare('SELECT position,record,version,method FROM wiki_proofs WHERE topic=?').all(id);
	const versions=new Map(refs.map(r=>[String(r.record_id),r.version]));
	if(![...page.summary,...page.timeline].every((c,i)=>c.ids.length && c.ids.every(r=>proof.some(p=>
		p.position===i && p.record===r && p.version===versions.get(r) && (p.method==='exact'||p.method==='review'))))) return;
	return { page, serial:Number(row.serial), strategy:String(row.strategy), refs };
}
