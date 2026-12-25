import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withinWorkspace } from '../workspace';
import { storageStat, writeStoredJson } from './jsonFile';
import { conversationDirectory, scribeConversationPaths } from './paths';

/** 以实际落盘的文件为准。历史消息可能经过压缩，也可能只记录了部分备份。 */
export async function reviewConversationBackups(vault: string, ids: readonly string[]) {
	const paths = scribeConversationPaths(await realpath(vault));
	async function scan() {
		const files = [];
		for (const id of ids) {
			const folder = join(conversationDirectory(paths.conversations, id), 'backups');
			if (!await storageStat(folder)) continue;
			if (await realpath(folder) !== folder) throw new Error('备份文件夹不可用。');
			for (const task of (await readdir(folder)).sort()) {
				const directory = join(folder, task);
				if (!(await lstat(directory)).isDirectory()) throw new Error('备份目录无效。');
				for (const name of (await readdir(directory)).sort()) {
					if (!name.endsWith('.bak')) continue;
					const path = join(directory, name);
					const stat = await lstat(path);
					if (!stat.isFile() || stat.nlink !== 1) throw new Error('备份文件无效。');
					files.push({ id, task, name, path, size: stat.size, modified: stat.mtimeMs, changed: stat.ctimeMs, ino: stat.ino });
				}
			}
		}
		return files;
	}
	const files = await scan();
	async function verify() {
		if (JSON.stringify(await scan()) !== JSON.stringify(files)) throw new Error('备份已变化，请重新核对。');
	}
	return {
		count: files.length, owners: new Set(files.map(file => file.id)), verify,
		async exportTo(destination: string, sources: ReadonlyMap<string, string> = new Map()) {
			const parent = await realpath(destination);
			if (withinWorkspace(paths.root, parent)) throw new Error('请在插件数据目录外另存。');
			await verify();
			const root = await mkdtemp(join(parent, 'Scribe-backups-'));
			const manifest = [];
			for (const file of files) {
				const relative = [file.id, file.task, file.name].join('/');
				const target = join(root, relative);
				await mkdir(dirname(target), { recursive: true, mode: 0o700 });
				await copyFile(file.path, target, constants.COPYFILE_EXCL);
				if ((await lstat(target)).size !== file.size) throw new Error('另存的备份不完整。');
				manifest.push({ file: relative, bytes: file.size, original: sources.get(relative) });
			}
			await verify();
			await writeStoredJson(join(root, 'index.json'), manifest);
			return root;
		},
	};
}
