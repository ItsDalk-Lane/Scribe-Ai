// 可复现的构建内容标识：只按相对路径、文件长度与内容哈希计算，不含时间、本机绝对路径或 git 元数据。
import { createHash } from 'node:crypto';
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

// 源码包可能没有 Git。扫描源码和脚本时按完整目录名跳过本机状态和生成物。
const ignoredDirectories = new Set([
	'node_modules', '.git', '.obsidian', '.mimosa', '.scribe-ai', '.playwright-mcp',
	'.vscode', '.idea', '.history', '.cache', '.vite', '.vitest', '.turbo', '.parcel-cache', '__pycache__',
	'cache', 'tmp', 'temp', '.tmp', '.temp', 'dist', 'out', 'output',
	'test', 'tests', '__tests__', '__snapshots__', '__fixtures__', '__mocks__',
	'coverage', '.nyc_output', 'test-output', 'test-results', 'playwright-report', 'blob-report',
]);
const ignoredFiles = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.eslintcache', '.stylelintcache']);

function isLocalOrTestFile(name) {
	if (ignoredFiles.has(name.toLowerCase()) || /^(?:\._|\.#|~\$)|[~#]$/u.test(name)) return true;
	if (/\.(?:cache|log(?:\.\d+)?|map|tsbuildinfo|snap|lcov|cpuprofile|heapsnapshot|pid)$/iu.test(name)) return true;
	// 包括先写临时文件再替换的 modelEfforts.json.<pid>.tmp，以及保留原扩展名的编辑器副本。
	if (/\.(?:tmp|temp|bak|backup|orig|rej|sw[nop]|part)(?:\.[^.]+)?$/iu.test(name)) return true;
	return /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(name);
}

async function collect(directory, root, files, include) {
	let entries;
	try { entries = await readdir(directory, { withFileTypes: true }); }
	catch (error) { if (error?.code === 'ENOENT') return; throw error; }
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		const absolute = path.join(directory, entry.name);
		const relative = path.relative(root, absolute).split(path.sep).join('/');
		if (entry.isDirectory()) {
			if (ignoredDirectories.has(entry.name.toLowerCase())) continue;
			await collect(absolute, root, files, include);
			continue;
		}
		if (entry.isFile() && include(entry.name) && !isLocalOrTestFile(entry.name)) files.push(relative);
	}
}

async function listBuildInputs(root) {
	const files = [];
	await collect(path.join(root, 'src'), root, files, () => true);
	await collect(path.join(root, 'scripts'), root, files, name => name.endsWith('.mjs'));
	// 清单和样式直接交付。主程序由输入生成，只补充源码目录外实际嵌入的资源。
	for (const name of [
		'manifest.json', 'styles.css', 'docs/brand/scribe-ribbon.png', 'THIRD_PARTY_NOTICES.md',
		'package.json', 'package-lock.json', 'tsconfig.json', 'esbuild.config.mjs',
	]) {
		try {
			await access(path.join(root, name));
			files.push(name);
		} catch (error) { if (error?.code !== 'ENOENT') throw error; }
	}
	return new Set(files.sort());
}

export async function buildIdentity(root = process.cwd()) {
	const inputs = await listBuildInputs(root);
	const hash = createHash('sha256');
	for (const relative of inputs) {
		const data = await readFile(path.join(root, relative));
		hash.update(relative);
		hash.update('\0');
		hash.update(String(data.length));
		hash.update('\0');
		hash.update(data);
		hash.update('\0');
	}
	return { digest: hash.digest('hex').slice(0, 16), inputs };
}

export async function buildDigest(root) {
	return (await buildIdentity(root)).digest;
}

// 用同一次计算的输入清单核对打包结果。第三方依赖由锁文件覆盖，未写入产物的模块不参与核对。
export function verifyBundledInputs(inputs, ...metafiles) {
	const missing = new Set();
	for (const meta of metafiles) {
		for (const output of Object.values(meta.outputs)) {
			for (const [name, { bytesInOutput }] of Object.entries(output.inputs)) {
				const file = name.replaceAll('\\', '/');
				if (bytesInOutput > 0 && !file.split('/').includes('node_modules') && !inputs.has(file)) missing.add(file);
			}
		}
	}
	if (missing.size) throw new Error('构建标识遗漏了实际打包的文件 ' + [...missing].sort().join(', '));
}
