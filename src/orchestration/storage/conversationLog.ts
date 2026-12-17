import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ownedPrivateDirectory } from '../../tools/support/resultSpill';
import { hasFileErrorCode } from '../../tools/support/pathUtils';
import type { CommunicationLogEntry } from '../../types';
import { conversationDiagnosticName } from './paths';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** 单个日志文件的上限，超过后只保留最近的行，避免长期运行把文件撑大。 */
const MAX_FILE_BYTES = 1_000_000;
const KEPT_LINES = 500;
const fallbackScope = 'global';
const scopePattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,95}$/u;

export interface ConversationLogStore {
	/** 按对话分文件追加；没有对话归属的记录归入 global。 */
	append(scope: string | undefined, entry: CommunicationLogEntry): void;
	/** 删除最久没有新记录的日志文件；保留天数为 0 时永久保留。 */
	sweep(retentionDays: number, now?: number): void;
	/** 与归档共用一次遍历。返回的清理函数报告是否修改了该会话目录。 */
	beginSweep?(retentionDays: number, now: number): ((id: string) => boolean) | undefined;
	/** 删除一段对话的日志，删除对话时一并调用。 */
	remove(scope: string): void;
	clear(): void;
	size(): number;
}

function scopeName(scope: string | undefined): string | undefined {
	const name = scope?.toLowerCase();
	return name && scopePattern.test(name) ? name : undefined;
}

export function createConversationLogStore(directory: string, conversations?: string): ConversationLogStore {
	const parent = dirname(directory);
	const vault = realpathSync(dirname(parent));
	const base = join(vault, basename(parent));
	const logs = join(base, basename(directory));
	const conversationRoot = conversations && join(base, basename(conversations));
	const removed = new Set<string>();
	function checkedDirectory(create = false): boolean {
		try {
			if (!ownedPrivateDirectory(base) || realpathSync(base) !== base) throw new Error('诊断日志目录位置已变化。');
			if (create) {
				try { mkdirSync(logs, { mode: 0o700 }); }
				catch (error) { if (!hasFileErrorCode(error, 'EEXIST')) throw error; }
			}
			if (!create && !lstatSync(logs, { throwIfNoEntry: false })) return false;
			if (!ownedPrivateDirectory(logs) || realpathSync(logs) !== logs) throw new Error('诊断日志目录位置已变化。');
			return true;
		} catch (error) {
			if (hasFileErrorCode(error, 'ENOENT') && !create) return false;
			throw error;
		}
	}
	function files(): string[] {
		return checkedDirectory() ? readdirSync(logs).filter((name) => name.endsWith('.jsonl') && scopeName(name.slice(0, -6))) : [];
	}
	function inspect(name: string, directory = logs) {
		if (directory === logs ? !checkedDirectory() : !ownedPrivateDirectory(directory) || realpathSync(directory) !== directory) return;
		const path = join(directory, name);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) return;
		if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new Error('诊断日志文件位置已变化。');
		return { path, stat };
	}
	function scopedDirectory(owner: string): string | undefined {
		if (!conversationRoot || !ownedPrivateDirectory(base) || !ownedPrivateDirectory(conversationRoot)) return;
		const directory = join(conversationRoot, owner);
		return ownedPrivateDirectory(directory) && realpathSync(directory) === directory ? directory : undefined;
	}
	function scopedDirectories() {
		if (!conversationRoot || !ownedPrivateDirectory(conversationRoot)) return [];
		return readdirSync(conversationRoot).flatMap((id) => {
			const owner = scopeName(id);
			const directory = owner && scopedDirectory(id);
			return directory ? [directory] : [];
		});
	}
	function remove(name: string, cutoff = Infinity, directory = logs) {
		const info = inspect(name, directory);
		if (!info || !(info.stat.mtimeMs < cutoff)) return false;
		unlinkSync(info.path);
		return true;
	}
	function sweepGlobal(retentionDays: number, now: number) {
		const cutoff = now - retentionDays * MS_PER_DAY;
		for (const name of files()) remove(name, cutoff);
		return cutoff;
	}
	return {
			append(scope, entry) {
				const normalized = scopeName(scope);
				const owner = normalized ?? fallbackScope;
				if (removed.has(owner)) return;
				const folder = scope && normalized && conversations ? scopedDirectory(scope) : logs;
				if (!folder) return;
				const name = folder === logs ? owner + '.jsonl' : conversationDiagnosticName(owner);
				const path = join(folder, name);
				const flags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
				try {
					if (folder === logs) checkedDirectory(true);
					const previous = inspect(name, folder);
					const fd = openSync(path, flags | constants.O_APPEND | (previous ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
					try {
						const current = fstatSync(fd);
						const actual = inspect(name, folder)?.stat;
						if (!actual || !current.isFile() || current.nlink !== 1 || current.ino !== actual.ino || current.dev !== actual.dev
							|| (previous && (current.ino !== previous.stat.ino || current.dev !== previous.stat.dev))) return;
						if (current.size > MAX_FILE_BYTES) {
							const lines = readFileSync(fd, 'utf8').trimEnd().split('\n').slice(-KEPT_LINES);
							// Windows 的追加句柄没有截断权限，改经同一文件的普通写句柄保留最近几行。
							const rotating = openSync(path, flags);
							try {
								const kept = fstatSync(rotating);
								if (!kept.isFile() || kept.nlink !== 1 || kept.ino !== current.ino || kept.dev !== current.dev) {
									throw new Error('诊断日志文件位置已变化。');
								}
								ftruncateSync(rotating, 0);
								writeSync(rotating, lines.join('\n') + '\n');
							} finally { closeSync(rotating); }
						}
					writeSync(fd, JSON.stringify(entry) + '\n');
				} finally { closeSync(fd); }
			} catch { /* 诊断写入失败不影响模型请求。 */ }
		},
		sweep(retentionDays, now = Date.now()) {
			if (!(retentionDays > 0)) return;
			const cutoff = sweepGlobal(retentionDays, now);
			for (const directory of scopedDirectories()) remove(conversationDiagnosticName(basename(directory)), cutoff, directory);
		},
		beginSweep(retentionDays, now) {
			if (!(retentionDays > 0)) return;
			const cutoff = sweepGlobal(retentionDays, now);
			return id => {
				if (!conversationRoot || !scopeName(id) || !ownedPrivateDirectory(base) || !ownedPrivateDirectory(conversationRoot)) return false;
				// 删除前会紧接着核对末级目录的所有者、真实路径以及文件身份。
				// 在同一段同步操作中无需对末级目录再做一次相同检查。
				return remove(conversationDiagnosticName(id), cutoff, join(conversationRoot, id));
			};
		},
		remove(scope) {
			const name = scopeName(scope);
			if (name) {
				removed.add(name);
				const scoped = scopedDirectory(scope);
				if (scoped) remove(conversationDiagnosticName(scope), Infinity, scoped);
				remove(name + '.jsonl');
			}
		},
		clear() {
			for (const name of files()) remove(name);
			for (const directory of scopedDirectories()) remove(conversationDiagnosticName(basename(directory)), Infinity, directory);
		},
		size() {
			try { return files().reduce((total, name) => total + (inspect(name)?.stat.size ?? 0), 0)
				+ scopedDirectories().reduce((total, directory) => total + (inspect(conversationDiagnosticName(basename(directory)), directory)?.stat.size ?? 0), 0); }
			catch { return 0; }
		},
	};
}
