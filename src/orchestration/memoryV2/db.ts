import { statfsSync, statSync } from 'node:fs';
import { wikiSchema9 } from './wikiSchema';
import { mkdir, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { loadNodeSqlite, type SqliteDatabase, type SqliteModule } from '../knowledge/sqlite';
import { pairSchema, publishChanges, publish } from './pair';
import { wikiSchema, wikiReady, bindWikiClock } from './wikiStore';
import { libraryIdForVault } from './scope';
import { MemoryV2Error, type MemoryV2DatabaseStatus } from './types';

export const MEMORY_V2_SCHEMA_VERSION = 9;
export const MEMORY_V2_DIRECTORY = join('.scribe-ai', 'memory-v2');
export const MEMORY_V2_FILENAME = 'archive.sqlite';
export const RESIDENT_PATH = '.scribe-ai/memory-v2/resident.sqlite';

export function databaseVersion(db: SqliteDatabase): number {
	const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
	if (!Number.isSafeInteger(version) || version < 0) throw new MemoryV2Error('unavailable', '记忆主存版本信息无效。', { reason: 'corrupt' });
	if (version > MEMORY_V2_SCHEMA_VERSION) throw new MemoryV2Error('too-new', '记忆主存由更新版本创建，已保留原库并关闭写入。');
	return version;
}

export function memoryV2DatabasePath(vaultRoot: string): string {
	return join(vaultRoot, MEMORY_V2_DIRECTORY, MEMORY_V2_FILENAME);
}

export interface MemoryV2DatabaseOptions {
	/** 回退后重新启用前只检查现有库并收窄权限，禁止在此步骤建库或升级。 */
	existingOnly?: boolean;
	vaultRoot: string;
	ownerContext: string;
	deviceBinding: string;
	sqliteLoader?: () => Promise<SqliteModule | undefined>;
	migrationFault?: (stage: string) => void;
	clock?: () => number;
}

const schemaV1 = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE workspaces(
	key TEXT PRIMARY KEY, kind TEXT NOT NULL, canonical_path TEXT NOT NULL,
	device_binding TEXT NOT NULL, library_id TEXT NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER, directory_version TEXT
);
CREATE TABLE scope_bindings(
	scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, workspace_key TEXT, conversation_id TEXT,
	task_id TEXT, target_version TEXT, PRIMARY KEY(scope_type, scope_key)
);
CREATE TABLE sources(
	id TEXT PRIMARY KEY, kind TEXT NOT NULL, identity_key TEXT NOT NULL, block_key TEXT NOT NULL,
	independence_key TEXT NOT NULL, fingerprint TEXT NOT NULL, status TEXT NOT NULL,
	verification TEXT, conversation_id TEXT, task_id TEXT, message_id TEXT, call_id TEXT,
	branch_key TEXT, ordinal INTEGER, instruction_fingerprint TEXT, content_fingerprint TEXT,
	workspace_key TEXT, manual_version INTEGER, manual_at INTEGER,
	locator_json TEXT NOT NULL, created_at INTEGER NOT NULL, verified_at INTEGER NOT NULL, block_reason TEXT
);
CREATE UNIQUE INDEX sources_identity_fingerprint ON sources(identity_key, fingerprint);
CREATE TABLE source_blocks(key TEXT PRIMARY KEY, kind TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE forgotten_fingerprints(kind TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(kind, hash));
CREATE TABLE records(
	id TEXT PRIMARY KEY, library_id TEXT NOT NULL, kind TEXT NOT NULL, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL,
	subject TEXT, topic TEXT, status TEXT NOT NULL, current_version INTEGER NOT NULL,
	manual_locked INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
	deleted_at INTEGER, purged_at INTEGER, verification TEXT NOT NULL DEFAULT 'ok', invalidation_reason TEXT
);
CREATE TABLE record_versions(
	record_id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
	body TEXT NOT NULL, conditions TEXT NOT NULL, valid_from INTEGER, valid_until INTEGER, event_date TEXT,
	evidence_kind TEXT NOT NULL, status TEXT NOT NULL, manual_locked INTEGER NOT NULL,
	subject TEXT, topic TEXT, created_at INTEGER NOT NULL, operation_id TEXT,
	PRIMARY KEY(record_id, version)
);
CREATE TABLE record_sources(
	record_id TEXT NOT NULL, version INTEGER NOT NULL, source_id TEXT NOT NULL, position INTEGER NOT NULL,
	PRIMARY KEY(record_id, version, source_id)
);
CREATE TABLE pins(
	record_id TEXT PRIMARY KEY, pinned INTEGER NOT NULL, pin_group TEXT NOT NULL,
	rank REAL NOT NULL, config_version INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE relations(
	id TEXT PRIMARY KEY, kind TEXT NOT NULL, from_id TEXT NOT NULL, from_version INTEGER NOT NULL,
	to_id TEXT NOT NULL, to_version INTEGER NOT NULL, created_at INTEGER NOT NULL, created_by TEXT
);
CREATE TABLE derived_items(
	id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL,
	status TEXT NOT NULL, content TEXT, invalidated_at INTEGER, reason TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE derived_inputs(
	derived_id TEXT NOT NULL, record_id TEXT NOT NULL, version INTEGER NOT NULL,
	PRIMARY KEY(derived_id, record_id, version)
);
CREATE TABLE invalidations(
	id TEXT PRIMARY KEY, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, target_version INTEGER,
	reason TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER
);
CREATE TABLE operations(
	job_id TEXT,
	id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, action TEXT NOT NULL, actor TEXT NOT NULL,
	targets_json TEXT NOT NULL, result_json TEXT NOT NULL, applied_at INTEGER NOT NULL,
	undo_of TEXT, undone_by TEXT, undoable INTEGER NOT NULL
);
CREATE TABLE settings(
	scope_key TEXT PRIMARY KEY, values_json TEXT NOT NULL, updated_at INTEGER NOT NULL, config_version INTEGER NOT NULL
);
CREATE TABLE grants(
	deep_original INTEGER NOT NULL DEFAULT 0,
	original_text INTEGER NOT NULL DEFAULT 0,
	id TEXT PRIMARY KEY, owner_context TEXT NOT NULL, library_id TEXT NOT NULL, workspace_key TEXT,
	conversation_id TEXT NOT NULL, conversation_kind TEXT, entry TEXT NOT NULL, task_id TEXT,
	target_version TEXT NOT NULL, source_versions_json TEXT NOT NULL, purposes_json TEXT NOT NULL,
	recipient_json TEXT, captured_by TEXT NOT NULL, captured_at INTEGER NOT NULL,
	parent_grant_id TEXT, revoked_at INTEGER, revocation_json TEXT, batch_json TEXT
);
CREATE TABLE purge_requests(
	token TEXT PRIMARY KEY, record_id TEXT NOT NULL, expected_version INTEGER NOT NULL,
	owner_context TEXT NOT NULL, created_at INTEGER NOT NULL, consumed_at INTEGER
);
CREATE TABLE history_previews(
	token TEXT PRIMARY KEY, owner_context TEXT NOT NULL, payload_json TEXT NOT NULL,
	created_at INTEGER NOT NULL, consumed_at INTEGER
);
CREATE TABLE purge_tombstones(record_id TEXT PRIMARY KEY, versions INTEGER NOT NULL, purged_at INTEGER NOT NULL);
CREATE TABLE change_log(
	id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, action TEXT NOT NULL,
	actor TEXT, record_id TEXT, detail_json TEXT
);
CREATE TABLE pending_deliveries(
	id TEXT PRIMARY KEY, task_id TEXT, status TEXT NOT NULL, bound_json TEXT NOT NULL,
	created_at INTEGER NOT NULL, invalidated_at INTEGER, reason TEXT
);
`;


const schemaV3 = `
CREATE TABLE IF NOT EXISTS pending_writes(
	cancel_requested_at INTEGER,
	input_key TEXT,
	grant_id TEXT,
	id TEXT PRIMARY KEY, actor TEXT NOT NULL, library_id TEXT NOT NULL, workspace_key TEXT, conversation_id TEXT,
	task_id TEXT, target_version TEXT, action TEXT NOT NULL, quote TEXT NOT NULL, scope_type TEXT, scope_key TEXT,
	text TEXT, pin INTEGER NOT NULL DEFAULT 0, target_id TEXT, expected_version INTEGER, operation_id TEXT,
	status TEXT NOT NULL, reason TEXT, result_json TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
	confirmed_at INTEGER, cancelled_at INTEGER
);
CREATE TABLE IF NOT EXISTS write_undo_tokens(
	duplicate INTEGER NOT NULL DEFAULT 0,
	token TEXT PRIMARY KEY, operation_id TEXT NOT NULL, actor TEXT NOT NULL, conversation_id TEXT, task_id TEXT,
	record_ids_json TEXT NOT NULL, versions_json TEXT NOT NULL, quote TEXT, created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL, consumed_at INTEGER
);
CREATE TABLE IF NOT EXISTS deep_jobs(
	delivery TEXT NOT NULL DEFAULT 'sync',
	id TEXT PRIMARY KEY, actor TEXT NOT NULL, library_id TEXT NOT NULL, workspace_key TEXT, conversation_id TEXT NOT NULL,
	task_id TEXT NOT NULL, target_version TEXT NOT NULL, grant_id TEXT, receiver_json TEXT NOT NULL,
	goal TEXT NOT NULL, status TEXT NOT NULL, result_meta_json TEXT, error TEXT, created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL, delivered_at INTEGER, cancelled_at INTEGER, dispatched INTEGER NOT NULL DEFAULT 0,
	quota_day TEXT, quota_month TEXT
);
`;

const schemaV5 = `
CREATE TABLE IF NOT EXISTS background_jobs(
	lease_expires_at INTEGER,
	progress_json TEXT,
	scope_key TEXT,
	scope_type TEXT,
	committed_at INTEGER,
	dispatch_outcome TEXT,
	request_id TEXT,
	claim_generation INTEGER NOT NULL DEFAULT 0,
	claim_token TEXT,
	id TEXT PRIMARY KEY, kind TEXT NOT NULL, actor TEXT NOT NULL, library_id TEXT NOT NULL, workspace_key TEXT,
	conversation_id TEXT, task_id TEXT, target_version TEXT, grant_id TEXT, receiver_json TEXT,
	status TEXT NOT NULL, source_version TEXT, dedupe_key TEXT NOT NULL, payload_json TEXT NOT NULL,
	result_json TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
	dispatched INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0,
	batch_id TEXT, started_at INTEGER
);
CREATE INDEX IF NOT EXISTS background_jobs_status ON background_jobs(status, kind);
CREATE UNIQUE INDEX IF NOT EXISTS background_jobs_dedupe ON background_jobs(dedupe_key);
`;

const schemaV6 = `
CREATE TABLE IF NOT EXISTS background_events(
	id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, task_id TEXT NOT NULL, status TEXT NOT NULL,
	finished_at INTEGER, dedupe_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS background_events_pending ON background_events(consumed_at, created_at);
`;

const schemaFix2 = `
CREATE TABLE IF NOT EXISTS background_requests(
	id TEXT PRIMARY KEY, job_id TEXT NOT NULL, stage TEXT NOT NULL, request_id TEXT NOT NULL,
	dispatched INTEGER NOT NULL DEFAULT 0,
	outcome TEXT NOT NULL DEFAULT 'reserved', created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS background_requests_job ON background_requests(job_id, dispatched);
`;

const baseSchema=schemaV1+schemaV3+schemaV5+schemaV6+schemaFix2+pairSchema;
const schemaFor=(v:number)=>baseSchema+(v>=8?wikiSchema:'')+(v>=9?wikiSchema9:'');
const sides=['main','resident'] as const;
const catalog=(db:SqliteDatabase)=>new Map(sides.flatMap(side=>db.prepare(
	'SELECT type,name,sql FROM '+side+".sqlite_master WHERE name NOT LIKE 'sqlite_%'").all()
	.map(row=>[side+'.'+String(row.type)+'.'+String(row.name),String(row.sql).replace(/\s+/gu,' ').trim()] as const)));
const templates=new Map<number,ReturnType<typeof catalog>>();
function checkStructure(db:SqliteDatabase,sqlite:SqliteModule,version:number) {
	const invalid=()=>new MemoryV2Error('unavailable','记忆库结构或完整性检查未通过，已停止写入。',{reason:'corrupt'});
	if(!templates.has(version)) {
		const reference=new sqlite.DatabaseSync(':memory:');
		try {
			reference.exec("ATTACH DATABASE ':memory:' AS resident");
			reference.exec(schemaFor(version));
			templates.set(version,catalog(reference));
		} finally {reference.close();}
	}
	const actual=catalog(db),expected=templates.get(version)!;
	for(const [name,sql] of expected) if(actual.get(name)!==sql) throw invalid();
	for(const name of actual.keys()) if(name.includes('.wiki_')&&!expected.has(name)) throw invalid();
	for(const side of sides) {
		if(db.prepare('PRAGMA '+side+'.quick_check').get()?.quick_check!=='ok' ||
			db.prepare('PRAGMA '+side+'.foreign_key_check').get()) throw invalid();
	}
}

const transactions = new WeakMap<SqliteDatabase, { check: () => void; publish: () => void }>();

export function inTransaction<T>(db: SqliteDatabase, fn: () => T): T {
	db.exec('BEGIN IMMEDIATE');
	try {
		const hooks = transactions.get(db);
		hooks?.check();
		const result = fn();
		hooks?.publish();
		db.exec('COMMIT');
		return result;
	} catch (error) {
		try { db.exec('ROLLBACK'); } catch { /* 回滚失败继续抛出原错误 */ }
		throw error;
	}
}

/** 同一数据库路径的首次打开、迁移与首写按顺序执行，避免多个实例互相踩踏。 */
const pathLocks = new Map<string, Promise<unknown>>();

function withPathLock<T>(path: string, task: () => Promise<T>): Promise<T> {
	const previous = pathLocks.get(path) ?? Promise.resolve();
	const run = previous.catch(() => undefined).then(task);
	const settled = run.catch(() => undefined);
	pathLocks.set(path, settled);
	void settled.finally(() => { if (pathLocks.get(path) === settled) pathLocks.delete(path); });
	return run;
}

interface LoadedState {
	exists: boolean;
	db: SqliteDatabase | null;
	schemaVersion: number | null;
	readOnly: boolean;
	rebindRequired: boolean;
}

/** 每个笔记库独立主存：惰性打开、版本检查、事务迁移失败保留原库字节。 */
export class MemoryV2Database {
	readonly path: string;
	readonly directory: string;
	private loaded?: Promise<LoadedState>;
	private loadedState?: LoadedState;
	private failure?: MemoryV2Error;
	private closed = false;
	private libraryId?: Promise<string>;

	constructor(private readonly options: MemoryV2DatabaseOptions) {
		this.path = memoryV2DatabasePath(options.vaultRoot);
		this.directory = dirname(this.path);
	}

	private get clock() { return this.options.clock ?? (() => Date.now()); }

	private libraryIdOf(): Promise<string> {
		this.libraryId ??= libraryIdForVault(this.options.vaultRoot);
		return this.libraryId;
	}

	private async module(): Promise<SqliteModule | undefined> {
		try { return await (this.options.sqliteLoader ?? loadNodeSqlite)(); } catch { return undefined; }
	}

	private setFailure(error: MemoryV2Error): never {
		if (!this.failure) this.failure = error;
		throw this.failure;
	}

	private ensureOpen(db?: SqliteDatabase | null): void {
		if (!this.closed) return;
		try { db?.close(); } catch { /* 与同步卸载同时发生时可能已经关闭。 */ }
		throw new MemoryV2Error('unavailable', '记忆主存已关闭。');
	}

	private async ensureLoaded(): Promise<LoadedState> {
		this.ensureOpen();
		if (this.loadedState) return this.loadedState;
		if (this.failure) throw this.failure;
		this.loaded ??= withPathLock(this.path, () => this.load());
		try {
			const state = await this.loaded;
			this.ensureOpen(state.db);
			this.loadedState = state;
			return state;
		} catch (error) {
			if (error instanceof MemoryV2Error) {
				this.failure = error;
				throw error;
			}
			throw error;
		}
	}

	private async fileInfo() {
		const inspect = async (path: string) => {
			try {
				const info = await lstat(path);
				if (!info.isFile() || info.nlink !== 1) throw new MemoryV2Error('unavailable', '记忆库文件路径无效。');
				return info;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
				throw error;
			}
		};
		const [archive, resident] = await Promise.all([inspect(this.path), inspect(this.residentPath)]);
		if (!!archive !== !!resident) throw new MemoryV2Error('unavailable', '缺少配对的记忆库。', { reason: 'corrupt' });
		return archive;
	}

	private get residentPath() { return join(this.options.vaultRoot, RESIDENT_PATH); }

	private async load(): Promise<LoadedState> {
		const sqlite = await this.module();
		if (!sqlite) this.setFailure(new MemoryV2Error('unavailable', '当前环境不支持本地 SQLite，记忆不可用。'));
		if (!await this.fileInfo()) return { exists: false, db: null, schemaVersion: null, readOnly: false, rebindRequired: false };
		return this.connect(sqlite, false);
	}

	private async connect(sqlite: SqliteModule, create: boolean): Promise<LoadedState> {
		const library = await this.libraryIdOf();
		this.ensureOpen();
		const db = new sqlite.DatabaseSync(this.path);
		bindWikiClock(db,this.clock);
		try {
			db.exec('PRAGMA busy_timeout=4000; PRAGMA foreign_keys=ON');
			db.prepare('ATTACH DATABASE ? AS resident').run(this.residentPath);
			for (const side of ['main','resident']) {
				if (create) db.exec('PRAGMA '+side+'.journal_mode=DELETE');
				db.exec('PRAGMA '+side+'.synchronous=FULL');
			}
			if (create) inTransaction(db, () => {
				if (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get()) return;
				this.options.migrationFault?.('before-schema');
				db.exec(schemaFor(MEMORY_V2_SCHEMA_VERSION));
				this.options.migrationFault?.('after-schema');
				const now = this.clock();
				const pair = randomUUID();
				for (const side of ['main','resident']) {
					const insert = db.prepare('INSERT INTO '+side+'.meta(key,value) VALUES (?,?)');
					insert.run('owner_context',this.options.ownerContext);
					insert.run('library_id',library);
					insert.run('role',side==='main'?'archive':'resident');
					insert.run('pair_id',pair);
					insert.run('published','0');
					insert.run('created_at',String(now));
					insert.run('schema_version',String(MEMORY_V2_SCHEMA_VERSION));
					db.exec('PRAGMA '+side+'.user_version='+MEMORY_V2_SCHEMA_VERSION);
				}
				db.exec("INSERT INTO meta VALUES('pin_config_version','0')");
				db.prepare("INSERT INTO settings VALUES('library','{}',?,1)").run(now);
			});
			const startVersion = databaseVersion(db);
			if (![7,8,MEMORY_V2_SCHEMA_VERSION].includes(startVersion)) throw new MemoryV2Error('unavailable','记忆结构不兼容。',{reason:'corrupt'});
			let stamp='';
			const state={exists:true,db,schemaVersion:startVersion,readOnly:false,rebindRequired:false};
			const validate = (expected = databaseVersion(db)) => {
				if (![7,8,MEMORY_V2_SCHEMA_VERSION].includes(expected) || (expected>=8)!==wikiReady(db) || expected<state.schemaVersion)
					throw new MemoryV2Error('unavailable','记忆结构不完整。',{reason:'corrupt'});
				const next=JSON.stringify([expected,...sides.map(s=>db.prepare('PRAGMA '+s+'.schema_version').get()?.schema_version)]);
				if(next!==stamp) {
					checkStructure(db,sqlite,expected);
					stamp=next;
				}
				const rows = db.prepare(`SELECT a.key,a.value AS a,r.value AS r FROM main.meta a JOIN resident.meta r USING(key)
					WHERE a.key IN ('owner_context','library_id','pair_id','published','role','schema_version')`).all();
				if (rows.length !== 6 || rows.some(row => row.key==='role' ? row.a!=='archive'||row.r!=='resident' :
					(!row.a && row.key!=='owner_context') || row.a!==row.r || (row.key==='schema_version' && Number(row.a)!==expected) ||
					(row.key==='published' && !/^\d+$/u.test(String(row.a))))) throw new MemoryV2Error('unavailable','记忆库配对失效。',{reason:'corrupt'});
				for (const side of ['main','resident']) {
					const version = Number(db.prepare('PRAGMA '+side+'.user_version').get()?.user_version);
					if (version>MEMORY_V2_SCHEMA_VERSION) throw new MemoryV2Error('too-new','记忆库版本过新。');
					if (version!==expected || db.prepare('PRAGMA '+side+'.journal_mode').get()?.journal_mode!=='delete'
						|| db.prepare('PRAGMA '+side+'.synchronous').get()?.synchronous!==2) throw new MemoryV2Error('unavailable','记忆库版本或日志模式不兼容。',{reason:'corrupt'});
				}
				state.schemaVersion=expected;
			};
			db.exec('BEGIN');
			validate(startVersion);
			const owner = this.readMeta(db);
			db.exec('COMMIT');
			const rebindRequired = owner.ownerContext!==this.options.ownerContext || owner.libraryId!==library;
			transactions.set(db,{
				check: () => {
					validate();
					const meta = this.readMeta(db);
					if (meta.ownerContext!==owner.ownerContext || meta.libraryId!==owner.libraryId) throw new MemoryV2Error('rebind-required','记忆库归属已变化。');
				},
				publish: () => publishChanges(db,this.clock()),
			});
			state.readOnly=state.rebindRequired=rebindRequired;
			return state;
		} catch (error) {
			db.close();
			if (error instanceof MemoryV2Error) throw error;
			throw new MemoryV2Error(create?'migration-failed':'unavailable','记忆库初始化中断或文件损坏，已保留原文件。',{reason:'corrupt'});
		}
	}

	readMeta(db: SqliteDatabase): { ownerContext: string; libraryId: string } {
		try {
			const rows = db.prepare("SELECT key, value FROM meta WHERE key IN ('owner_context', 'library_id')").all() as { key: string; value: string }[];
			const map = new Map(rows.map(row => [row.key, row.value]));
			return { ownerContext: map.get('owner_context') ?? '', libraryId: map.get('library_id') ?? '' };
		} catch {
			return { ownerContext: '', libraryId: '' };
		}
	}

	/** 每次访问都核对数据库归属；重新绑定后旧实例必须立刻失效。 */
	private async assertBinding(db: SqliteDatabase): Promise<void> {
		transactions.get(db)?.check();
		const meta = this.readMeta(db);
		const libraryId = await this.libraryIdOf().catch(() => '');
		this.ensureOpen(db);
		if (meta.ownerContext !== this.options.ownerContext || (meta.libraryId !== '' && meta.libraryId !== libraryId)) {
			if (this.loadedState) { this.loadedState = { ...this.loadedState, readOnly: true, rebindRequired: true }; }
			throw new MemoryV2Error('rebind-required', '本地身份或笔记库已变化，需先预览重新绑定。');
		}
	}

	async status(): Promise<MemoryV2DatabaseStatus> {
		if (this.closed) return { available: false, reason: 'sqlite-unavailable', exists: false, readOnly: true, schemaVersion: null, path: this.path };
		try {
			const state = await this.ensureLoaded();
			if (state.db && !state.rebindRequired) {
				try { await this.assertBinding(state.db); }
				catch (error) {
					if (error instanceof MemoryV2Error && error.code === 'rebind-required') {
						return { available: false, reason: 'rebind-required', exists: state.exists, readOnly: true, schemaVersion: state.schemaVersion, path: this.path };
					}
					throw error;
				}
			}
			return {
				available: !state.rebindRequired,
				...(state.rebindRequired ? { reason: 'rebind-required' as const } : {}),
				exists: state.exists,
				readOnly: state.rebindRequired,
				schemaVersion: state.schemaVersion,
				path: this.path,
			};
		} catch (error) {
			const reason = error instanceof MemoryV2Error
				? (error.code === 'too-new' ? 'too-new' : error.code === 'migration-failed' ? 'migration-failed'
					: (error.details?.reason === 'corrupt' ? 'corrupt' : 'sqlite-unavailable'))
				: 'sqlite-unavailable';
			const exists = Boolean(await this.fileInfo().catch(() => true));
			return { available: false, reason, exists, readOnly: true, schemaVersion: null, path: this.path };
		}
	}

	/** 仅用于同步取消回调：返回当前已打开且可写的数据库连接，不触发建库或异步加载。 */
	tryOpenDbSync(): SqliteDatabase | undefined {
		if (this.closed || !this.loadedState || this.loadedState.rebindRequired || this.loadedState.readOnly) return undefined;
		const db=this.loadedState.db;
		if(!db || this.loadedState.schemaVersion!==MEMORY_V2_SCHEMA_VERSION) return;
		try {transactions.get(db)?.check();return db;} catch {return;}
	}

	/** 只读访问：没有文件时返回 null（空库语义），不提前创建目录或文件。 */
	async readDb(): Promise<SqliteDatabase | null> {
		if (this.closed) throw new MemoryV2Error('unavailable', '记忆主存已关闭。');
		let state = await this.ensureLoaded();
		if (!state.db && !state.rebindRequired) {
			// 另一实例可能刚刚创建了主库；重新检查而不是继续当空库。
			const appeared = await this.fileInfo();
			if (appeared) {
				this.loaded = undefined;
				this.loadedState = undefined;
				state = await this.ensureLoaded();
			}
		}
		if (state.rebindRequired) throw new MemoryV2Error('rebind-required', '本地身份或笔记库已变化，需先预览重新绑定。');
		if (state.db) await this.assertBinding(state.db);
		return state.db;
	}

	/** 写入访问：首次写入才创建私有目录和主库；串行执行并在事务内重新检查。 */
	async writeDb(enabling = false): Promise<SqliteDatabase> {
		const db = await this.writableConnection();
		if (this.loadedState?.schemaVersion === MEMORY_V2_SCHEMA_VERSION || this.options.existingOnly) return db;
		if (!enabling && !db.prepare("SELECT 1 FROM settings WHERE scope_key='library' AND json_extract(values_json,'$.masterEnabled')=1").get()) return db;
		// 同一连接独占两库，锁内再次核对身份。旧实例每次写事务都核对结构版本。
		const check = transactions.get(db)!.check;
		const sqlite=await this.module();
		if(!sqlite) throw new MemoryV2Error('unavailable','记忆库暂不可用。');
		const stats=statfsSync(this.directory);
		if(stats.bavail*stats.bsize<2*(statSync(this.path).size+statSync(this.residentPath).size)+4*1024*1024)
			throw new MemoryV2Error('migration-failed','空间不足，已延后记忆库升级。');
		this.options.migrationFault?.('space-checked');
		let committed=false;
		const inventory=(handle:SqliteDatabase)=>JSON.stringify([
			handle.prepare('SELECT id,current_version,verification,status FROM records ORDER BY id').all(),
			handle.prepare('SELECT id,version,deleted,locked FROM resident.rules ORDER BY id').all(),
			handle.prepare("SELECT value FROM meta WHERE key='pair_id'").get(),
		]);
		let before='';
		db.exec('BEGIN EXCLUSIVE');
		try {
			check();
			const origin=databaseVersion(db);
			before=inventory(db);
			if (origin === 7 || origin === 8) {
				const worker = db.prepare('SELECT owner,pid FROM executor WHERE id=1').get();
				if (worker?.owner) {
					let live=true;
					try { if (Number(worker.pid)>0) process.kill(Number(worker.pid),0); }
					catch (error) { live=(error as NodeJS.ErrnoException).code!=='ESRCH'; }
					if (live) throw new MemoryV2Error('unavailable','后台正在执行，请稍后重试升级。');
				}
				for (const side of ['main','resident']) {
					if (db.prepare('PRAGMA '+side+'.quick_check').get()?.quick_check!=='ok' ||
						db.prepare('PRAGMA '+side+'.foreign_key_check').get()) throw new Error('integrity');
				}
				if(origin===7) db.exec(wikiSchema);
				db.exec(wikiSchema9);
				db.exec(`DELETE FROM wiki_actions;
					DELETE FROM wiki_outline;
					DELETE FROM wiki_gaps;
					DELETE FROM wiki_review WHERE state='pending';
					DELETE FROM wiki_links WHERE manual=0 OR kind='depends';
					DELETE FROM task_views;
					DELETE FROM read_pages;
					INSERT INTO wiki_sources SELECT record,lower(hex(randomblob(16))),'legacy','migration',permission,fingerprint,0 FROM wiki_documents;
					UPDATE background_jobs SET status='failed',error='dispatch-unknown',progress_json=NULL
						WHERE kind='wiki' AND dispatched<>0 AND status IN ('queued','waiting-model','running');
					DELETE FROM wiki_revision; DELETE FROM wiki_proofs;`);
				db.prepare(`INSERT INTO wiki_wake SELECT r.id,CASE WHEN valid_from>? THEN valid_from ELSE valid_until END
					FROM records r JOIN record_versions v ON v.record_id=r.id AND r.current_version=v.version
					WHERE r.status='active' AND (valid_from>? OR valid_until>?)`).run(this.clock(),this.clock(),this.clock());
				db.exec(`UPDATE topics SET body=NULL,states=NULL,version=version+1;
					UPDATE resident.directory SET provisional=1,version=(SELECT version FROM topics WHERE id=directory.id)
						WHERE EXISTS(SELECT 1 FROM topics WHERE id=directory.id);
					UPDATE derived_items SET content=NULL,status='invalid',reason='legacy' WHERE kind IN ('wiki','wiki-build');
					UPDATE background_jobs SET progress_json=NULL,status='stale',error='obsolete-progress'
						WHERE kind='wiki' AND status IN ('queued','waiting-model','running') AND dispatched=0;`);
				for (const side of ['main','resident']) {
					db.exec("UPDATE "+side+".meta SET value='9' WHERE key='schema_version'; PRAGMA "+side+".user_version=9");
					this.options.migrationFault?.('wiki-'+side);
				}
				publish(db);
				check();
			}
			if (databaseVersion(db)!==MEMORY_V2_SCHEMA_VERSION || before!==inventory(db)) throw new Error('version');
			this.options.migrationFault?.('before-commit');
			db.exec('COMMIT');
			committed=true;
			this.options.migrationFault?.('after-commit');
			// 用全新连接复核持久化结果，避免使同一服务仍在读取的句柄失效。
			if(!await this.fileInfo()) throw new Error('post-migration-missing');
			const reopened=await this.connect(sqlite,false);
			try {
				if(reopened.rebindRequired || reopened.schemaVersion!==MEMORY_V2_SCHEMA_VERSION || before!==inventory(reopened.db!))
					throw new Error('post-migration');
			} finally {reopened.db?.close();}
			return db;
		} catch (error) {
			if(!committed) {
				try {db.exec('ROLLBACK');} catch { /* 提交结果未知，下一连接先验库 */ }
			}
			if(this.loadedState) this.loadedState.schemaVersion=databaseVersion(db);
			if(committed || databaseVersion(db)===MEMORY_V2_SCHEMA_VERSION) {
				this.setFailure(new MemoryV2Error('migration-failed','升级结果需重开核实，已停止本次写入。'));
			}
			if(error instanceof MemoryV2Error) throw error;
			throw new MemoryV2Error('migration-failed','记忆升级已回滚。');
		}
	}

	private async writableConnection(): Promise<SqliteDatabase> {
		if (this.closed) throw new MemoryV2Error('unavailable', '记忆主存已关闭。');
		if (this.failure) throw this.failure;
		let state = this.loadedState ?? await this.ensureLoaded();
		if (state.rebindRequired) throw new MemoryV2Error('rebind-required', '本地身份或笔记库已变化，需先预览重新绑定。');
		if (state.db) {
			await this.assertBinding(state.db);
			return state.db;
		}
		state = await withPathLock(this.path, async () => {
			this.ensureOpen();
			if (this.loadedState?.db) return this.loadedState;
			const appeared = await this.fileInfo();
			if (appeared) {
				this.loaded = undefined;
				this.loadedState = undefined;
				this.failure = undefined;
				const loaded = await this.load();
				this.ensureOpen(loaded.db);
				this.loaded = Promise.resolve(loaded);
				this.loadedState = loaded;
				return loaded;
			}
			this.ensureOpen();
			if (this.options.existingOnly) throw new MemoryV2Error('unavailable', '已有记忆库不存在。');
			const created = await this.createFresh();
			this.ensureOpen(created.db);
			this.loaded = Promise.resolve(created);
			this.loadedState = created;
			return created;
		});
		if (state.rebindRequired) throw new MemoryV2Error('rebind-required', '本地身份或笔记库已变化，需先预览重新绑定。');
		if (state.db) await this.assertBinding(state.db);
		if (!state.db) throw new MemoryV2Error('unavailable', '记忆主存不可用。');
		return state.db;
	}

	private async createFresh(): Promise<LoadedState> {
		await mkdir(this.directory,{recursive:true,mode:0o700});
		const sqlite = await this.module();
		if (!sqlite) throw new MemoryV2Error('unavailable','当前环境不支持本地 SQLite。');
		return this.connect(sqlite,!await this.fileInfo());
	}

	/** 需要越过隔离提示的特殊操作（预览/确认重新绑定）。 */
	async openInspecting(): Promise<{ db: SqliteDatabase | null; meta: { ownerContext: string; libraryId: string } }> {
		if (this.failure) throw this.failure;
		const state = await this.ensureLoaded();
		if (!state.db) return { db: null, meta: { ownerContext: '', libraryId: '' } };
		return { db: state.db, meta: this.readMeta(state.db) };
	}

	async reopenAfterRebind(): Promise<void> {
		try { this.loadedState?.db?.close(); } catch { /* 忽略 */ }
		this.loadedState = undefined;
		this.loaded = undefined;
		this.failure = undefined;
	}

	close(): void {
		this.closed = true;
		try { this.loadedState?.db?.close(); } catch { /* 忽略 */ }
		this.loadedState = undefined;
	}
}
