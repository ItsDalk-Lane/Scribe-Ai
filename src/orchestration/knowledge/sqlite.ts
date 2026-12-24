import { createRequire } from 'node:module';

/** node:sqlite 只能惰性加载：运行环境缺少该模块时返回不可用，不能影响其他功能。 */

export type SqliteParameter = string | number | bigint | null | Uint8Array;

export interface SqliteRunResult {
	changes: number | bigint;
	lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
	run(...params: SqliteParameter[]): SqliteRunResult;
	get(...params: SqliteParameter[]): Record<string, unknown> | undefined;
	all(...params: SqliteParameter[]): Record<string, unknown>[];
}

export interface SqliteDatabase {
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
	close(): void;
}

export interface SqliteModule {
	DatabaseSync: new (path: string, options?: { readOnly?: boolean; enableForeignKeyConstraints?: boolean }) => SqliteDatabase;
}

export type SqliteModuleLoader = () => Promise<SqliteModule | undefined>;

/** 测试或宿主可注入的加载钩子；字段为 null 表示禁用该加载路径，省略时按运行时能力探测。 */
export interface SqliteLoadHooks {
	getBuiltinModule?: ((id: string) => unknown) | null;
	requireModule?: ((id: string) => unknown) | null;
}

function asSqliteModule(loaded: unknown): SqliteModule | undefined {
	if (!loaded || typeof loaded !== 'object') return undefined;
	const candidate = loaded as { DatabaseSync?: unknown };
	return typeof candidate.DatabaseSync === 'function' ? candidate as SqliteModule : undefined;
}

function defaultGetBuiltinModule(): ((id: string) => unknown) | undefined {
	try {
		if (typeof process === 'undefined' || typeof process.getBuiltinModule !== 'function') return undefined;
		return (id: string) => process.getBuiltinModule(id);
	} catch {
		return undefined;
	}
}

let cachedRequire: ((id: string) => unknown) | null | undefined;

function defaultRequireModule(): ((id: string) => unknown) | undefined {
	if (cachedRequire !== undefined) return cachedRequire ?? undefined;
	try {
		if (typeof __filename !== 'string') {
			cachedRequire = null;
		} else {
			cachedRequire = createRequire(__filename);
		}
	} catch {
		cachedRequire = null;
	}
	return cachedRequire ?? undefined;
}

/**
 * 默认加载器按顺序惰性尝试：process.getBuiltinModule → CommonJS require。
 * 不保留动态 import('node:sqlite')：打包为 CJS 后它会被 Electron 渲染进程当作浏览器动态导入拦截。
 */
export async function loadNodeSqlite(hooks: SqliteLoadHooks = {}): Promise<SqliteModule | undefined> {
	const getBuiltinModule = hooks.getBuiltinModule === undefined ? defaultGetBuiltinModule() : hooks.getBuiltinModule;
	if (getBuiltinModule) {
		try {
			const loaded = asSqliteModule(getBuiltinModule('node:sqlite'));
			if (loaded) return loaded;
		} catch {
			/* 该路径不可用，继续尝试下一种加载方式 */
		}
	}
	const requireModule = hooks.requireModule === undefined ? defaultRequireModule() : hooks.requireModule;
	if (requireModule) {
		try {
			const loaded = asSqliteModule(requireModule('node:sqlite'));
			if (loaded) return loaded;
		} catch {
			/* 该路径不可用，返回不可用状态 */
		}
	}
	return undefined;
}

export async function resolveSqliteModule(loader?: SqliteModuleLoader): Promise<SqliteModule | undefined> {
	try {
		const loaded = await (loader ?? loadNodeSqlite)();
		if (!loaded || typeof loaded.DatabaseSync !== 'function') return undefined;
		return loaded;
	} catch {
		return undefined;
	}
}