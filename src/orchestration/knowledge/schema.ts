import { knowledgeError, type SearchMode } from './types';
import type { SqliteDatabase } from './sqlite';

export const KNOWLEDGE_SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	title TEXT NOT NULL,
	content_fingerprint TEXT NOT NULL,
	version_fingerprint TEXT NOT NULL,
	source_size INTEGER NOT NULL DEFAULT 0,
	source_dev INTEGER,
	source_ino INTEGER,
	mtime_ms REAL,
	source_ctime_ms REAL,
	char_count INTEGER NOT NULL DEFAULT 0,
	block_count INTEGER NOT NULL DEFAULT 0,
	chunk_count INTEGER NOT NULL DEFAULT 0,
	status TEXT NOT NULL DEFAULT 'indexed',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	indexed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_kind ON documents(kind);
CREATE TABLE IF NOT EXISTS chunks (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	chunk_index INTEGER NOT NULL,
	text TEXT NOT NULL,
	content_hash TEXT NOT NULL,
	locator TEXT NOT NULL,
	heading_path TEXT NOT NULL DEFAULT '[]',
	block_indexes TEXT NOT NULL DEFAULT '[]',
	created_at INTEGER NOT NULL,
	UNIQUE(doc_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
CREATE INDEX IF NOT EXISTS idx_chunks_doc_hash ON chunks(doc_id, content_hash);
CREATE TABLE IF NOT EXISTS knowledge_points (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	point_key TEXT NOT NULL,
	title TEXT NOT NULL,
	summary TEXT,
	category TEXT,
	keywords TEXT NOT NULL DEFAULT '[]',
	content TEXT,
	locator TEXT,
	chunk_indexes TEXT NOT NULL DEFAULT '[]',
	metadata TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE(doc_id, point_key)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_points_doc ON knowledge_points(doc_id);
CREATE TABLE IF NOT EXISTS entities (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	entity_key TEXT NOT NULL,
	name TEXT NOT NULL,
	type TEXT NOT NULL,
	description TEXT,
	aliases TEXT NOT NULL DEFAULT '[]',
	locator TEXT,
	metadata TEXT NOT NULL DEFAULT '{}',
	UNIQUE(doc_id, entity_key)
);
CREATE INDEX IF NOT EXISTS idx_entities_doc ON entities(doc_id);
CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name);
CREATE TABLE IF NOT EXISTS relations (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	relation_key TEXT NOT NULL,
	source_kind TEXT NOT NULL,
	source_key TEXT NOT NULL,
	target_kind TEXT NOT NULL,
	target_key TEXT NOT NULL,
	type TEXT NOT NULL,
	description TEXT,
	weight REAL,
	locator TEXT,
	metadata TEXT NOT NULL DEFAULT '{}',
	UNIQUE(doc_id, relation_key)
);
CREATE INDEX IF NOT EXISTS idx_relations_doc ON relations(doc_id);
CREATE TABLE IF NOT EXISTS obsidian_metadata (
	doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
	aliases TEXT NOT NULL DEFAULT '[]',
	tags TEXT NOT NULL DEFAULT '[]',
	properties TEXT NOT NULL DEFAULT '{}',
	links TEXT NOT NULL DEFAULT '[]',
	wikilinks TEXT NOT NULL DEFAULT '[]',
	headings TEXT NOT NULL DEFAULT '[]',
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vectors (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	kind TEXT NOT NULL CHECK(kind IN ('original','title','knowledge','entity','relation')),
	owner_key TEXT NOT NULL,
	model TEXT NOT NULL,
	dimensions INTEGER NOT NULL,
	vector BLOB NOT NULL,
	content_hash TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE(doc_id, kind, owner_key, model)
);
CREATE INDEX IF NOT EXISTS idx_vectors_doc ON vectors(doc_id, kind, model);
CREATE TABLE IF NOT EXISTS chunk_terms (
	term TEXT NOT NULL,
	chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
	freq INTEGER NOT NULL,
	PRIMARY KEY(term, chunk_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_chunk_terms_chunk ON chunk_terms(chunk_id);
CREATE TABLE IF NOT EXISTS build_jobs (
	id TEXT PRIMARY KEY,
	scope TEXT NOT NULL DEFAULT 'null',
	status TEXT NOT NULL DEFAULT 'running',
	total INTEGER NOT NULL DEFAULT 0,
	processed INTEGER NOT NULL DEFAULT 0,
	skipped INTEGER NOT NULL DEFAULT 0,
	failed INTEGER NOT NULL DEFAULT 0,
	error TEXT,
	started_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS build_failures (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	job_id TEXT,
	path TEXT,
	stage TEXT NOT NULL DEFAULT 'index',
	code TEXT NOT NULL,
	message TEXT NOT NULL,
	details TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_failures_job ON build_failures(job_id);
CREATE INDEX IF NOT EXISTS idx_failures_path ON build_failures(path);
CREATE TABLE IF NOT EXISTS usage_records (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	job_id TEXT,
	doc_id TEXT,
	stage TEXT NOT NULL,
	model TEXT,
	calls INTEGER NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	metadata TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_job ON usage_records(job_id);
CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_records(created_at);
`;

function tableExists(db: SqliteDatabase, name: string): boolean {
	const row = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name);
	return Boolean(row);
}

function readMeta(db: SqliteDatabase, key: string): string | undefined {
	const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
	return row && typeof row.value === 'string' ? row.value : undefined;
}

function writeMeta(db: SqliteDatabase, key: string, value: string): void {
	db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

function tryCreateFts(db: SqliteDatabase): boolean {
	try {
		db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(tokens, tokenize='unicode61')");
		return tableExists(db, 'chunk_fts');
	} catch {
		return false;
	}
}

export interface SchemaResult {
	searchMode: SearchMode;
	schemaVersion: number;
}

export function initializeSchema(db: SqliteDatabase, options: { disableFts5?: boolean } = {}): SchemaResult {
	const versionRow = db.prepare('PRAGMA user_version').get();
	const version = Number(versionRow?.user_version ?? 0);
	if (!Number.isInteger(version) || version > KNOWLEDGE_SCHEMA_VERSION) {
		throw knowledgeError('database-version-unsupported', `知识库数据库版本（${String(versionRow?.user_version)}）高于当前支持的版本 ${KNOWLEDGE_SCHEMA_VERSION}。`);
	}
	db.exec(SCHEMA_SQL);
	// 旧库补列：只增加源文件身份信息，不改其他表结构或版本号。
	const documentColumns = new Set(db.prepare('PRAGMA table_info(documents)').all()
		.map((row) => typeof row.name === 'string' ? row.name : ''));
	if (!documentColumns.has('source_dev')) db.exec('ALTER TABLE documents ADD COLUMN source_dev INTEGER');
	if (!documentColumns.has('source_ino')) db.exec('ALTER TABLE documents ADD COLUMN source_ino INTEGER');
	if (!documentColumns.has('source_ctime_ms')) db.exec('ALTER TABLE documents ADD COLUMN source_ctime_ms REAL');
	if (version < KNOWLEDGE_SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${KNOWLEDGE_SCHEMA_VERSION}`);
	let stored = readMeta(db, 'search_mode');
	let searchMode: SearchMode;
	if (stored === 'fts5' || stored === 'terms') {
		searchMode = stored;
	} else if (options.disableFts5) {
		searchMode = 'terms';
	} else {
		searchMode = tryCreateFts(db) ? 'fts5' : 'terms';
	}
	if (searchMode === 'fts5' && !tryCreateFts(db)) {
		// 运行环境缺少 FTS5 时降级为词项表；搜索仍可用。
		searchMode = 'terms';
	}
	if (!stored || stored !== searchMode) writeMeta(db, 'search_mode', searchMode);
	return { searchMode, schemaVersion: KNOWLEDGE_SCHEMA_VERSION };
}
