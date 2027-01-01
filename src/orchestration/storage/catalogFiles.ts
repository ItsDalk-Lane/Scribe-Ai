import { lstatSync, realpathSync, unlinkSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress } from 'node:zlib';
import { sameVersion } from '../../tools/support/pathUtils';
import { textCompression } from './conversationArchive';
import { ensurePrivateStoredDirectory, openStoredFile, storageStat, writeStoredFile } from './jsonFile';
import { scribeDataPaths } from './paths';

const compress = promisify(brotliCompress);
const decompress = promisify(brotliDecompress);
const maxBytes = 64 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function publicCatalog(value: unknown) {
	return object(value) && typeof value.fetchedAt === 'number' && Number.isFinite(value.fetchedAt) && object(value.data)
		&& Object.keys(value).every(key => ['fetchedAt', 'etag', 'lastModified', 'data'].includes(key))
		&& [value.etag, value.lastModified].every(field => field === undefined || typeof field === 'string');
}

// 旧版按服务商缓存的发现结果。设置中保存的模型规格、连接配置和凭据不属于此格式。
function retiredCatalog(value: unknown) {
	if (!object(value) || value.version !== 1 || !object(value.providers) || Object.keys(value).length !== 2) return false;
	const rows = Object.values(value.providers);
	const strings = (list: unknown) => Array.isArray(list) && list.every(item => typeof item === 'string');
	return rows.length > 0 && rows.every(row => object(row)
		&& Object.keys(row).every(key => ['key', 'updatedAt', 'source', 'models', 'specializedModels', 'details'].includes(key))
		&& typeof row.key === 'string' && typeof row.updatedAt === 'string' && Number.isFinite(Date.parse(row.updatedAt))
		&& typeof row.source === 'string' && ['pi', 'bundled', 'provider', 'docs', 'models.dev'].includes(row.source)
		&& strings(row.models) && (row.specializedModels === undefined || strings(row.specializedModels)) && object(row.details));
}

function unchanged(path: string, before: Stats) {
	return realpathSync(path) === path && sameVersion(lstatSync(path), before);
}

async function readCatalog(path: string) {
	if (!await storageStat(path)) return;
	const { file, stat } = await openStoredFile(path, true);
	try {
		if (stat.size > maxBytes || !unchanged(path, stat)) return;
		const bytes = await file.readFile();
		const raw = path.endsWith('.br') ? await decompress(bytes, { maxOutputLength: maxBytes }) : bytes;
		const data: unknown = JSON.parse(raw.toString('utf8'));
		return unchanged(path, stat) ? { data, raw, stat } : undefined;
	} finally { await file.close(); }
}

export function createCatalogFiles(vaultRoot: string) {
	const paths = scribeDataPaths(vaultRoot);
	// 旧版会把 cache 下以合法会话编号命名的子目录迁入对话。全局目录只用独立文件。
	const target = join(paths.cache, 'models-dev-catalog.json.br');
	const efforts = join(paths.cache, 'model-effort-docs.json.br');
	const legacy = join(paths.conversations, 'models-dev-catalog.json');
	const retired = join(paths.cache, 'model-catalog.json');
	let tail = Promise.resolve();
	function serialized<T>(task: () => Promise<T>) {
		const result = tail.then(task);
		tail = result.then(() => {}, () => {});
		return result;
	}

	async function persist(raw: Buffer, current = () => true, file = target) {
		if (raw.length > maxBytes) return;
		await ensurePrivateStoredDirectory(paths.root, true);
		await ensurePrivateStoredDirectory(paths.cache);
		const before = await storageStat(file);
		if (before && !unchanged(file, before)) return;
		const packed = await compress(raw, textCompression);
		if (!(await decompress(packed, { maxOutputLength: maxBytes })).equals(raw)) throw new Error('模型目录压缩校验失败。');
		await writeStoredFile(file, packed, () => {
			if (!current() || realpathSync(paths.cache) !== paths.cache
				|| (before ? !unchanged(file, before) : lstatSync(file, { throwIfNoEntry: false }))) throw new Error('模型目录已变化。');
		});
	}

	async function migrate(current: () => boolean) {
		const old = await readCatalog(legacy);
		if (!old || !publicCatalog(old.data) || !current()) return;
		if (!await storageStat(target)) await persist(old.raw, () => current() && unchanged(legacy, old.stat));
		// 断电后可能同时存在新旧两份。只在安装好的文件能无损还原原字节时才移除原件。
		const installed = await readCatalog(target);
		if (installed?.raw.equals(old.raw) && current() && unchanged(target, installed.stat) && unchanged(legacy, old.stat)) unlinkSync(legacy);
	}

	return {
		read: () => serialized(async () => {
			const next = await readCatalog(target).catch(() => undefined);
			if (next && publicCatalog(next.data)) return next.data;
			return (await readCatalog(legacy))?.data;
		}),
		write: (entry: unknown) => serialized(() => persist(Buffer.from(JSON.stringify(entry)))),
		readEfforts: () => serialized(async () => (await readCatalog(efforts))?.data),
		writeEfforts: (pages: unknown) => serialized(() => persist(Buffer.from(JSON.stringify(pages)), undefined, efforts)),
		maintain: (current: () => boolean) => serialized(async () => {
			if (!current()) return;
			await migrate(current);
			const old = await readCatalog(retired);
			if (old && retiredCatalog(old.data) && current() && unchanged(retired, old.stat)) unlinkSync(retired);
		}),
	};
}
