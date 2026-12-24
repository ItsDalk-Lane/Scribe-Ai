import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateStoredDirectory } from '../storage/jsonFile';
import { SCRIBE_DATA_DIRECTORY } from '../storage/paths';
import { KnowledgeDatabase } from './database';
import { initializeSchema } from './schema';
import { requireCanonicalVaultRoot } from './scope';
import { resolveSqliteModule, type SqliteModuleLoader } from './sqlite';
import { KnowledgeError, knowledgeError, type KnowledgeDiagnostic } from './types';

export interface OpenKnowledgeDatabaseOptions {
	vaultRoot: string;
	loadSqlite?: SqliteModuleLoader;
	/** 测试或诊断用：跳过 FTS5，直接走词项表降级路径。 */
	disableFts5?: boolean;
}

export type OpenKnowledgeDatabaseResult =
	| { status: 'ready'; database: KnowledgeDatabase }
	| { status: 'unavailable'; diagnostic: KnowledgeDiagnostic };

export async function openKnowledgeDatabase(options: OpenKnowledgeDatabaseOptions): Promise<OpenKnowledgeDatabaseResult> {
	const sqlite = await resolveSqliteModule(options.loadSqlite);
	if (!sqlite) {
		return {
			status: 'unavailable',
			diagnostic: {
				code: 'database-unavailable',
				message: '当前运行环境不支持内置 SQLite（node:sqlite），知识库持久化不可用；其他功能不受影响。',
			},
		};
	}
	let root: string;
	try {
		root = await requireCanonicalVaultRoot(options.vaultRoot);
	} catch (error) {
		const message = error instanceof KnowledgeError ? error.diagnostic.message : '知识库根目录无效。';
		throw knowledgeError('database-invalid-path', '无法使用该知识库根目录：' + message, { path: options.vaultRoot });
	}
	let directory: string;
	try {
		await ensurePrivateStoredDirectory(join(root, SCRIBE_DATA_DIRECTORY), true);
		directory = join(root, SCRIBE_DATA_DIRECTORY, 'knowledge');
		await ensurePrivateStoredDirectory(directory);
	} catch (error) {
		throw knowledgeError('database-invalid-path', '无法准备知识库私有目录：' + (error instanceof Error ? error.message : String(error)));
	}
	const filePath = join(directory, 'knowledge.sqlite');
	try {
		let existed = false;
		try {
			const info = await lstat(filePath);
			existed = true;
			if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
				throw knowledgeError('database-invalid-path', '知识库数据库文件是链接或特殊文件。', { path: filePath });
			}
			if (await realpath(filePath) !== filePath) {
				throw knowledgeError('database-invalid-path', '知识库数据库文件路径包含符号链接。', { path: filePath });
			}
		} catch (error) {
			if (error instanceof KnowledgeError) throw error;
			if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
				throw knowledgeError('database-invalid-path', '无法读取知识库数据库文件信息。', { path: filePath });
			}
		}
		if (!existed) {
			const created = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
			await created.close();
		}
		const raw = new sqlite.DatabaseSync(filePath);
		try {
			raw.exec('PRAGMA foreign_keys = ON');
			raw.exec('PRAGMA busy_timeout = 5000');
			const schema = initializeSchema(raw, { disableFts5: options.disableFts5 });
			return {
				status: 'ready',
				database: new KnowledgeDatabase(raw, root, filePath, schema),
			};
		} catch (error) {
			try { raw.close(); } catch { /* 忽略关闭失败 */ }
			if (error instanceof KnowledgeError) throw error;
			throw knowledgeError('database-unavailable', '无法打开知识库数据库：' + (error instanceof Error ? error.message : String(error)), { path: filePath });
		}
	} catch (error) {
		if (error instanceof KnowledgeError) throw error;
		throw knowledgeError('database-invalid-path', '无法创建或打开知识库数据库：' + (error instanceof Error ? error.message : String(error)), { path: filePath });
	}
}
