// 结构 9 只向档案库增加控制信息。正文仍只有 derived_items 一处。
export const wikiSchema9 = `
CREATE TABLE wiki_policy(topic TEXT PRIMARY KEY, inputs TEXT NOT NULL, strategy TEXT NOT NULL, rule TEXT NOT NULL,
	serial INTEGER NOT NULL, through_seq INTEGER NOT NULL, checked INTEGER NOT NULL, outcome TEXT NOT NULL);
CREATE TABLE wiki_support(topic TEXT NOT NULL, position INTEGER NOT NULL, record TEXT NOT NULL, version INTEGER NOT NULL,
	source TEXT NOT NULL, fingerprint TEXT NOT NULL, role TEXT NOT NULL, valid_from INTEGER, valid_until INTEGER,
	PRIMARY KEY(topic,position,record,source,role));
CREATE INDEX wiki_support_by_source ON wiki_support(source,record);
CREATE INDEX wiki_support_by_record ON wiki_support(record,topic);
CREATE TABLE wiki_alias(topic TEXT NOT NULL, name TEXT NOT NULL, origin TEXT NOT NULL, PRIMARY KEY(topic,name));
CREATE TABLE wiki_basis(src TEXT NOT NULL,dst TEXT NOT NULL,kind TEXT NOT NULL,record TEXT NOT NULL,version INTEGER NOT NULL,
	PRIMARY KEY(src,dst,kind));
CREATE INDEX wiki_basis_record ON wiki_basis(record);
CREATE TABLE wiki_questions(topic TEXT NOT NULL, question TEXT NOT NULL, record TEXT NOT NULL, version INTEGER NOT NULL,
	role TEXT NOT NULL, batch TEXT, PRIMARY KEY(topic,question,record,role));
CREATE INDEX wiki_question_record ON wiki_questions(record);
CREATE INDEX wiki_question_batch ON wiki_questions(batch);
CREATE TABLE wiki_attempt(topic TEXT NOT NULL,job TEXT NOT NULL,packet INTEGER NOT NULL,position INTEGER NOT NULL,
	identity TEXT NOT NULL,outcome TEXT NOT NULL,reason TEXT, PRIMARY KEY(job,packet,position));
CREATE INDEX wiki_attempt_by_topic ON wiki_attempt(topic,job);
CREATE TABLE wiki_sources(record TEXT PRIMARY KEY, generation TEXT NOT NULL, state TEXT NOT NULL, batch TEXT NOT NULL,
	receiver TEXT NOT NULL, identity TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE INDEX wiki_by_identity ON wiki_sources(identity,generation);
CREATE TABLE wiki_wake(record TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX wiki_due ON wiki_wake(at);
CREATE TABLE wiki_history(batch TEXT NOT NULL, topic TEXT NOT NULL, question TEXT NOT NULL, grant_id TEXT NOT NULL,
	target TEXT NOT NULL, PRIMARY KEY(batch,topic,question));
CREATE INDEX wiki_history_topic ON wiki_history(topic,question);
CREATE TRIGGER wiki_retire_support AFTER DELETE ON wiki_revision BEGIN
	DELETE FROM wiki_support WHERE topic=OLD.topic;
END;
CREATE TRIGGER wiki_retire_basis AFTER DELETE ON wiki_links BEGIN
	DELETE FROM wiki_basis WHERE src=OLD.src AND dst=OLD.dst AND kind=OLD.kind;
END;
CREATE TRIGGER wiki_retire_question AFTER DELETE ON wiki_gaps BEGIN
	DELETE FROM wiki_questions WHERE topic=OLD.topic AND question=OLD.question;
END;
CREATE TRIGGER wiki_retire_control AFTER DELETE ON topics BEGIN
	DELETE FROM wiki_policy WHERE topic=OLD.id;
	DELETE FROM wiki_support WHERE topic=OLD.id;
	DELETE FROM wiki_alias WHERE topic=OLD.id;
	DELETE FROM wiki_history WHERE topic=OLD.id;
	DELETE FROM wiki_attempt WHERE topic=OLD.id;
END;
CREATE TRIGGER wiki_retire_source AFTER DELETE ON wiki_documents BEGIN
	DELETE FROM wiki_sources WHERE record=OLD.record;
END;
`;
