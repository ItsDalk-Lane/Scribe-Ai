// 可复现的构建内容标识：只按相对路径、文件长度与内容哈希计算，不含时间、本机绝对路径或 git 元数据。
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const ignoredDirectories = new Set(['node_modules', '.git', 'output', '.obsidian']);

async function collect(directory, root, files, include) {
	let entries;
	try { entries = await readdir(directory, { withFileTypes: true }); }
	catch (error) { if (error?.code === 'ENOENT') return; throw error; }
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		const absolute = path.join(directory, entry.name);
		const relative = path.relative(root, absolute).split(path.sep).join('/');
		if (entry.isDirectory()) {
			if (ignoredDirectories.has(entry.name)) continue;
			await collect(absolute, root, files, include);
			continue;
		}
		if (!entry.isFile()) continue;
		if (include(relative, entry.name)) files.push(relative);
	}
}

async function listBuildInputs(root) {
	const files = [];
	await collect(path.join(root, 'src'), root, files, (relative, name) => {
		if (/(?:^|\/)tests?\//u.test(relative) || /\.test\.[tj]sx?$/u.test(name)) return false;
		return true;
	});
	await collect(path.join(root, 'scripts'), root, files, (relative, name) => {
		return contentScript(relative, name);
	});
	for (const name of ['manifest.json', 'package.json', 'package-lock.json', 'tsconfig.json', 'esbuild.config.mjs', 'THIRD_PARTY_NOTICES.md']) {
		if (!files.includes(name)) {
			try {
				const data = await readFile(path.join(root, name), 'utf8');
				if (typeof data === 'string') files.push(name);
			} catch (error) { if (error?.code !== 'ENOENT') throw error; }
		}
	}
	return [...new Set(files)].sort();
}

function contentScript(relative, name) {
	return relative.startsWith('scripts/') && name.endsWith('.mjs') && !/\.test\.mjs$/u.test(name);
}

export async function buildDigest(root = process.cwd()) {
	const files = await listBuildInputs(root);
	const hash = createHash('sha256');
	for (const relative of files) {
		const data = await readFile(path.join(root, relative));
		hash.update(relative);
		hash.update('\0');
		hash.update(String(data.length));
		hash.update('\0');
		hash.update(data);
		hash.update('\0');
	}
	return hash.digest('hex').slice(0, 16);
}
