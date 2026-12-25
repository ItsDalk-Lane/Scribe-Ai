import { mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadNodeSqlite, type SqliteDatabase, type SqliteModule } from '../knowledge/sqlite';
import { libraryIdForVault } from './scope';
import { MemoryV2Error, type MemoryV2DatabaseStatus } from './types';

export const MEMORY_V2_SCHEMA_VERSION = 7;
export const MEMORY_V2_DIRECTORY = join('.scribe-ai', 'memory-v2');
export const MEMORY_V2_FILENAME = 'memory.sqlite';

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
	device_binding TEXT NOT NULL, library_id TEXT NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER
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
	id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, action TEXT NOT NULL, actor TEXT NOT NULL,
	targets_json TEXT NOT NULL, result_json TEXT NOT NULL, applied_at INTEGER NOT NULL,
	undo_of TEXT, undone_by TEXT, undoable INTEGER NOT NULL
);
CREATE TABLE settings(
	scope_key TEXT PRIMARY KEY, values_json TEXT NOT NULL, updated_at INTEGER NOT NULL, config_version INTEGER NOT NULL
);
CREATE TABLE grants(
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
	id TEXT PRIMARY KEY, actor TEXT NOT NULL, library_id TEXT NOT NULL, workspace_key TEXT, conversation_id TEXT,
	task_id TEXT, target_version TEXT, action TEXT NOT NULL, quote TEXT NOT NULL, scope_type TEXT, scope_key TEXT,
	text TEXT, pin INTEGER NOT NULL DEFAULT 0, target_id TEXT, expected_version INTEGER, operation_id TEXT,
	status TEXT NOT NULL, reason TEXT, result_json TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
	confirmed_at INTEGER, cancelled_at INTEGER
);
CREATE TABLE IF NOT EXISTS write_undo_tokens(
	token TEXT PRIMARY KEY, operation_id TEXT NOT NULL, actor TEXT NOT NULL, conversation_id TEXT, task_id TEXT,
	record_ids_json TEXT NOT NULL, versions_json TEXT NOT NULL, quote TEXT, created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL, consumed_at INTEGER
);
CREATE TABLE IF NOT EXISTS deep_jobs(
	id TEXT PRIMARY KEY, actor TEXT NOT NULL, library_id TEXT NOT NULL, workspace_key TEXT, conversation_id TEXT NOT NULL,
	task_id TEXT NOT NULL, target_version TEXT NOT NULL, grant_id TEXT, receiver_json TEXT NOT NULL,
	goal TEXT NOT NULL, status TEXT NOT NULL, result_meta_json TEXT, error TEXT, created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL, delivered_at INTEGER, cancelled_at INTEGER, dispatched INTEGER NOT NULL DEFAULT 0,
	quota_day TEXT, quota_month TEXT
);
`;

/** 第五阶段后台队列与旧库导入批次：只存来源定位与状态，不复制聊天正文。 */
const schemaV5 = `
CREATE TABLE IF NOT EXISTS background_jobs(
	id TEXT PRIMARY KEY, kind TEXT NOT NULL, actor TEXT NOT NULL, library_id TEXT NOT NULL, workspace_key TEXT,
	conversation_id TEXT, task_id TEXT, target_version TEXT, grant_id TEXT, receiver_json TEXT,
	status TEXT NOT NULL, source_version TEXT, dedupe_key TEXT NOT NULL, payload_json TEXT NOT NULL,
	result_json TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
	dispatched INTEGER NOT NULL DEFAULT 0, quota_day TEXT, quota_month TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
	batch_id TEXT, started_at INTEGER
);
CREATE INDEX IF NOT EXISTS background_jobs_status ON background_jobs(status, kind);
CREATE UNIQUE INDEX IF NOT EXISTS background_jobs_dedupe ON background_jobs(dedupe_key);
CREATE TABLE IF NOT EXISTS import_batches(
	id TEXT PRIMARY KEY, actor TEXT NOT NULL, library_id TEXT NOT NULL, workspace_key TEXT,
	status TEXT NOT NULL, payload_json TEXT NOT NULL, result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS import_items(
	id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, legacy_key TEXT NOT NULL, dedupe_key TEXT NOT NULL,
	record_id TEXT, operation_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS import_items_dedupe ON import_items(dedupe_key);
`;

/** S5-FIX1：持久事件收件箱、条件领取代次与逐次派发标识；旧库只补表补列，不改写既有记录。 */
const schemaV6 = `
CREATE TABLE IF NOT EXISTS background_events(
	id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, task_id TEXT NOT NULL, status TEXT NOT NULL,
	finished_at INTEGER, dedupe_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS background_events_pending ON background_events(consumed_at, created_at);
CREATE TABLE IF NOT EXISTS import_previews(
	token TEXT PRIMARY KEY, owner_context TEXT NOT NULL, library_id TEXT NOT NULL,
	payload_json TEXT NOT NULL, created_at INTEGER NOT NULL, consumed_at INTEGER
);
`;

function ensureColumn(db: SqliteDatabase, table: string, column: string, definition: string): void {
	const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
	if (!columns.some(item => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** 第四阶段修复增量列：均允许旧库原样保留后补齐，不重写既有记录。 */
export function ensureMemoryV2Columns(db: SqliteDatabase): void {
	ensureColumn(db, 'pending_writes', 'grant_id', 'TEXT');
	ensureColumn(db, 'pending_writes', 'input_key', 'TEXT');
	ensureColumn(db, 'grants', 'original_text', 'INTEGER NOT NULL DEFAULT 0');
	ensureColumn(db, 'grants', 'deep_original', 'INTEGER NOT NULL DEFAULT 0');
	ensureColumn(db, 'deep_jobs', 'delivery', "TEXT NOT NULL DEFAULT 'sync'");
	ensureColumn(db, 'write_undo_tokens', 'duplicate', 'INTEGER NOT NULL DEFAULT 0');
	ensureColumn(db, 'pending_writes', 'cancel_requested_at', 'INTEGER');
	// S5-FIX1：条件领取、逐次派发标识与提交关联；全部允许旧库原样保留后补齐。
	ensureColumn(db, 'background_jobs', 'claim_token', 'TEXT');
	ensureColumn(db, 'background_jobs', 'claim_generation', 'INTEGER NOT NULL DEFAULT 0');
	ensureColumn(db, 'background_jobs', 'request_id', 'TEXT');
	ensureColumn(db, 'background_jobs', 'dispatch_outcome', 'TEXT');
	ensureColumn(db, 'background_jobs', 'committed_at', 'INTEGER');
	ensureColumn(db, 'background_jobs', 'scope_type', 'TEXT');
	ensureColumn(db, 'background_jobs', 'scope_key', 'TEXT');
	ensureColumn(db, 'operations', 'job_id', 'TEXT');
}

/** S5-FIX1 增量表：与既有库结构版本升级一并执行，重复执行不产生重复表。 */
export function ensureMemoryV2Fix1Tables(db: SqliteDatabase): void {
	db.exec(schemaV6);
}

/** S5-FIX2：逐次请求独立预留台账、候选续跑进度与执行者租约；旧库只补表补列，不改写既有记录。 */
const schemaFix2 = `
CREATE TABLE IF NOT EXISTS background_requests(
	id TEXT PRIMARY KEY, job_id TEXT NOT NULL, stage TEXT NOT NULL, request_id TEXT NOT NULL,
	quota_day TEXT NOT NULL, quota_month TEXT NOT NULL, dispatched INTEGER NOT NULL DEFAULT 0,
	outcome TEXT NOT NULL DEFAULT 'reserved', created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS background_requests_job ON background_requests(job_id, dispatched);
`;

export function ensureMemoryV2Fix2(db: SqliteDatabase): void {
	db.exec(schemaFix2);
	ensureColumn(db, 'background_jobs', 'progress_json', 'TEXT');
	ensureColumn(db, 'background_jobs', 'lease_expires_at', 'INTEGER');
	ensureColumn(db, 'import_items', 'content_version', 'TEXT');
}

export function inTransaction<T>(db: SqliteDatabase, fn: () => T): T {
	db.exec('BEGIN IMMEDIATE');
	try {
		const result = fn();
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

	private async openReadOnly(Sqlite: SqliteModule): Promise<SqliteDatabase> {
		return new Sqlite.DatabaseSync(this.path, { readOnly: true });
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
		try { return await stat(this.path); }
		catch (error) {
			// 回退后的访问失败不能被当成空库，否则可能在以后恢复读取时沿用旧授权。
			if (this.options.existingOnly && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw new MemoryV2Error('unavailable', '无法确认现有记忆库的访问状态。');
			}
			return undefined;
		}
	}

	private async load(): Promise<LoadedState> {
		this.ensureOpen();
		const Sqlite = await this.module();
		this.ensureOpen();
		if (!Sqlite) this.setFailure(new MemoryV2Error('unavailable', '当前环境不支持本地 SQLite，记忆主存不可用。'));
		const fileInfo = await this.fileInfo();
		if (!fileInfo) {
			return { exists: false, db: null, schemaVersion: null, readOnly: false, rebindRequired: false };
		}
		if (!fileInfo.isFile()) this.setFailure(new MemoryV2Error('unavailable', '记忆主存路径不是数据库文件。'));
		// 先只读检查版本；版本过新时不打开写连接，保持原库字节不变。
		let version: number;
		try {
			const probe = await this.openReadOnly(Sqlite);
			try {
				version = databaseVersion(probe);
			} finally { probe.close(); }
		} catch (error) {
			if (error instanceof MemoryV2Error) this.setFailure(error);
			this.setFailure(new MemoryV2Error('unavailable', '记忆主存文件无法读取或已损坏。', { reason: 'corrupt' }));
		}
		const libraryId = await libraryIdForVault(this.options.vaultRoot);
		if (version < MEMORY_V2_SCHEMA_VERSION && this.options.existingOnly) {
			this.setFailure(new MemoryV2Error('unavailable', '已有记忆库版本不同，恢复前无法安全重置授权。'));
		}
		if (version < MEMORY_V2_SCHEMA_VERSION && !await this.ownershipMismatch(Sqlite, libraryId)) {
			this.ensureOpen();
			await this.migrate(Sqlite, version);
		}
		this.ensureOpen();
		const db = new Sqlite.DatabaseSync(this.path);
		try {
			db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 4000;');
		} catch { /* 旧驱动不支持 busy_timeout 时继续 */ }
		const meta = this.readMeta(db);
		const rebindRequired = meta.ownerContext !== this.options.ownerContext || meta.libraryId !== libraryId;
		try {
			const schemaVersion = databaseVersion(db);
			if (!rebindRequired && schemaVersion < MEMORY_V2_SCHEMA_VERSION) throw new MemoryV2Error('conflict', '记忆库版本已变化，请重新打开。');
			return { exists: true, db, schemaVersion, readOnly: rebindRequired, rebindRequired };
		} catch (error) { db.close(); throw error; }
	}

	private async ownershipMismatch(Sqlite: SqliteModule, libraryId: string): Promise<boolean> {
		try {
			const probe = await this.openReadOnly(Sqlite);
			try {
				const table = probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
				if (!table) return false;
				const meta = this.readMeta(probe);
				return (meta.ownerContext !== '' && meta.ownerContext !== this.options.ownerContext)
					|| (meta.libraryId !== '' && meta.libraryId !== libraryId);
			} finally { probe.close(); }
		} catch { return false; }
	}

	/** 调用方在同一写事务中先核对归属，再补齐结构。所有步骤一起提交或回滚。 */
	private applySchema(db: SqliteDatabase, libraryId: string): void {
		this.options.migrationFault?.('before-schema');
		const existingVersionTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'record_versions'").get();
		if (!existingVersionTable) {
			db.exec(schemaV1);
		} else {
			// 旧版库只补事件日期列与第四阶段工具表并升级版本号；既有记录、设置与元数据保持不变。
			const columns = db.prepare('PRAGMA table_info(record_versions)').all() as { name?: unknown }[];
			if (!columns.some(column => column.name === 'event_date')) db.exec('ALTER TABLE record_versions ADD COLUMN event_date TEXT');
		}
		db.exec(schemaV3);
		db.exec(schemaV5);
		ensureMemoryV2Fix1Tables(db);
		ensureMemoryV2Columns(db);
		ensureMemoryV2Fix2(db);
		this.options.migrationFault?.('after-schema');
		const now = this.clock();
		if (!existingVersionTable) {
			const insert = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
			insert.run('owner_context', this.options.ownerContext);
			insert.run('library_id', libraryId);
			insert.run('created_at', String(now));
			insert.run('schema_version', String(MEMORY_V2_SCHEMA_VERSION));
			insert.run('pin_config_version', '0');
			const defaults = db.prepare('INSERT OR REPLACE INTO settings(scope_key, values_json, updated_at, config_version) VALUES (?, ?, ?, ?)');
			defaults.run('library', JSON.stringify({}), now, 1);
		} else {
			db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(MEMORY_V2_SCHEMA_VERSION));
		}
		db.exec(`PRAGMA user_version = ${MEMORY_V2_SCHEMA_VERSION}`);
	}

	upgradeForRebind(db: SqliteDatabase, libraryId: string, expected: number): void {
		this.ensureOpen(db);
		const version = databaseVersion(db);
		if (version !== expected) throw new MemoryV2Error('conflict', '记忆库版本已变化，请重新预览。');
		if (version === MEMORY_V2_SCHEMA_VERSION) return;
		if (this.options.existingOnly) throw new MemoryV2Error('unavailable', '当前操作不能升级记忆库。');
		try { this.applySchema(db, libraryId); }
		catch { throw new MemoryV2Error('migration-failed', '记忆库升级失败，未更改绑定。', { fromVersion: version }); }
	}

	private async migrate(Sqlite: SqliteModule, fromVersion: number): Promise<void> {
		const db = new Sqlite.DatabaseSync(this.path);
		const libraryId = await libraryIdForVault(this.options.vaultRoot);
		try {
			db.exec('PRAGMA busy_timeout = 4000;');
			// 独占事务覆盖整个检查与迁移过程：回滚由 SQLite 自身按回滚日志/WAL 完成，绝不回写旧文件字节覆盖其他连接的新提交。
			db.exec('BEGIN EXCLUSIVE');
			// 事务内再次核对版本、存在性与归属：另一个实例可能已迁移或拥有该库。
			const currentVersion = databaseVersion(db);
			if (currentVersion >= MEMORY_V2_SCHEMA_VERSION) {
				db.exec('ROLLBACK');
				try { db.close(); } catch { /* 忽略关闭异常 */ }
				return;
			}
			const metaTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
			if (metaTable) {
				const existingMeta = this.readMeta(db);
				if ((existingMeta.ownerContext !== '' && existingMeta.ownerContext !== this.options.ownerContext)
					|| (existingMeta.libraryId !== '' && existingMeta.libraryId !== libraryId)) {
					db.exec('ROLLBACK');
					try { db.close(); } catch { /* 忽略关闭异常 */ }
					return;
				}
			}
			this.applySchema(db, libraryId);
			db.exec('COMMIT');
		} catch (error) {
			// 只依赖事务回滚恢复迁移前状态；其他连接在恢复窗口内提交的数据必须原样保留。
			try { db.exec('ROLLBACK'); } catch { /* 忽略回滚异常 */ }
			try { db.close(); } catch { /* 忽略关闭异常 */ }
			if (error instanceof MemoryV2Error) throw error;
			throw new MemoryV2Error('migration-failed', '记忆主存迁移失败；已保留原库并关闭写入。', { fromVersion });
		}
		try { db.close(); } catch { /* 关闭后重新打开 */ }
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
			const exists = Boolean(await this.fileInfo());
			return { available: false, reason, exists, readOnly: true, schemaVersion: null, path: this.path };
		}
	}

	/** 仅用于同步取消回调：返回当前已打开且可写的数据库连接，不触发建库或异步加载。 */
	tryOpenDbSync(): SqliteDatabase | undefined {
		if (this.closed || !this.loadedState || this.loadedState.rebindRequired || this.loadedState.readOnly) return undefined;
		return this.loadedState.db ?? undefined;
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
	async writeDb(): Promise<SqliteDatabase> {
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
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const Sqlite = await this.module();
		if (!Sqlite) throw new MemoryV2Error('unavailable', '当前环境不支持本地 SQLite，记忆主存不可用。');
		const db = new Sqlite.DatabaseSync(this.path);
		const libraryId = await libraryIdForVault(this.options.vaultRoot);
		try {
			db.exec('PRAGMA busy_timeout = 4000;');
			db.exec('BEGIN IMMEDIATE');
			// 事务内重新检查：若其他实例或进程已经建立主库，直接复用而不重建。
			const existingTables = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get() as { c?: unknown } | undefined;
			if (Number(existingTables?.c ?? 0) > 0) {
				db.exec('ROLLBACK');
				try { db.close(); } catch { /* 忽略 */ }
				const existing = await this.load();
				return existing;
			}
			this.applySchema(db, libraryId);
			db.exec('COMMIT');
			db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 4000;');
		} catch (error) {
			try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
			try { db.close(); } catch { /* 忽略 */ }
			// 绝不删除主库或已有 WAL 文件；失败后的空文件被保留，下次打开再按版本迁移。
			if (error instanceof MemoryV2Error) throw error;
			throw new MemoryV2Error('migration-failed', '记忆主存初始化失败；保留原文件并关闭写入。');
		}
		return { exists: true, db, schemaVersion: MEMORY_V2_SCHEMA_VERSION, readOnly: false, rebindRequired: false };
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
