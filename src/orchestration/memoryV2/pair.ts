import { refreshHabit } from './habits';
import { reconcileTopics } from './topics';
import type { SqliteDatabase } from '../knowledge/sqlite';

export const pairSchema = `
CREATE TABLE resident.meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE resident.directory(
	id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, line TEXT NOT NULL,
	version INTEGER NOT NULL, updated INTEGER NOT NULL, provisional INTEGER NOT NULL, tier INTEGER NOT NULL,
	last_used INTEGER, uses INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE resident.rules(
	id TEXT PRIMARY KEY, rule_key TEXT UNIQUE NOT NULL, text TEXT NOT NULL, channel TEXT NOT NULL, rank REAL NOT NULL,
	version INTEGER NOT NULL, locked INTEGER NOT NULL, deleted INTEGER NOT NULL, record_id TEXT,
	evidence TEXT NOT NULL, promoted INTEGER NOT NULL, confirmed INTEGER NOT NULL, triggered INTEGER, displayed INTEGER
);
CREATE TABLE resident.rule_history(id TEXT,version INTEGER,text TEXT,PRIMARY KEY(id,version));
CREATE TABLE topics(
	id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, object_key TEXT NOT NULL,
	title TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL DEFAULT 0,
	body TEXT, states TEXT, updated INTEGER NOT NULL, cold INTEGER NOT NULL DEFAULT 0, merged_into TEXT,
	UNIQUE(scope_type,scope_key,object_key)
);
CREATE TABLE members(record_id TEXT PRIMARY KEY,topic_id TEXT NOT NULL,version INTEGER NOT NULL);
CREATE INDEX members_by_topic ON members(topic_id);
CREATE TABLE task_views(binding TEXT PRIMARY KEY, items TEXT, sent INTEGER, updated INTEGER);
CREATE TABLE read_pages(id TEXT PRIMARY KEY,binding TEXT,offset INTEGER,items TEXT,remaining INTEGER,refreshed INTEGER,revision TEXT);
CREATE TABLE delivered_lines(binding TEXT,signature TEXT,PRIMARY KEY(binding,signature));
CREATE TABLE topic_usage(topic_id TEXT,task_id TEXT,at INTEGER NOT NULL,PRIMARY KEY(topic_id,task_id));
CREATE TABLE habit_proofs(record_id TEXT,source_id TEXT,group_id TEXT,channel TEXT,at INTEGER,PRIMARY KEY(record_id,source_id));
CREATE TABLE habits(record_id TEXT PRIMARY KEY, rule_key TEXT, channel TEXT, evidence TEXT, supports INTEGER, demoted INTEGER);
CREATE INDEX habits_by_rule ON habits(rule_key,channel);
CREATE TABLE maintenance_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,scope_type TEXT,scope_key TEXT,topic_id TEXT,
	record_id TEXT,task_id TEXT,at INTEGER,done INTEGER DEFAULT 0);
CREATE TABLE checkpoints(scope_type TEXT,scope_key TEXT,periodic INTEGER,through_seq INTEGER DEFAULT 0,PRIMARY KEY(scope_type,scope_key));
CREATE TABLE executor(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, pid INTEGER, generation INTEGER DEFAULT 0,
	stage TEXT, expires INTEGER, cancelled INTEGER DEFAULT 0, configuration INTEGER DEFAULT 0);
INSERT INTO executor(id) VALUES(1);
CREATE TABLE maintenance_requests(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
CREATE TABLE dirty_records(id TEXT PRIMARY KEY);
CREATE TRIGGER new_evidence AFTER INSERT ON record_sources BEGIN INSERT OR IGNORE INTO dirty_records VALUES(new.record_id); END;
CREATE TRIGGER changed_evidence AFTER UPDATE OF status ON sources WHEN old.status<>new.status BEGIN
 INSERT OR IGNORE INTO dirty_records SELECT record_id FROM record_sources WHERE source_id=new.id; END;
CREATE TRIGGER dirty_insert AFTER INSERT ON records BEGIN INSERT OR IGNORE INTO dirty_records VALUES(new.id); END;
CREATE TRIGGER dirty_update AFTER UPDATE ON records BEGIN INSERT OR IGNORE INTO dirty_records VALUES(new.id); END;
CREATE TRIGGER dirty_delete AFTER DELETE ON records BEGIN INSERT OR IGNORE INTO dirty_records VALUES(old.id); END;
`;

export function publish(db: SqliteDatabase) {
	db.exec("UPDATE main.meta SET value=value+1 WHERE key='published'; UPDATE resident.meta SET value=value+1 WHERE key='published'");
}

export function publishChanges(db: SqliteDatabase, _now: number) {
	if (!db.prepare('SELECT id FROM dirty_records LIMIT 1').get()) return;
	const ids=db.prepare('SELECT id FROM dirty_records').all().map(row=>String(row.id));
	reconcileTopics(db,ids,_now);
	for(const id of ids) refreshHabit(db,id,_now);
	db.exec('DELETE FROM dirty_records');
	publish(db);
}
