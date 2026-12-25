// S1-FIX2 保护核验：对比静态夹具与既有证据的内容哈希和修改时间，确认复验不改写它们。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

const REPO = process.cwd();
const S1 = join(REPO, 'docs/agent-memory-v2/s1-impl');
const PROTECTED_ROOTS = ['fixtures/legacy-vault-readonly', 'evidence'];
const FIXTURE_ROOT = 'fixtures/legacy-vault-readonly/';
const mode = process.argv[2];
const snapshotPath = resolve(process.argv[3] ?? join(S1, '.work', 's1-fix2-protected-before.json'));

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const toRel = (path) => relative(S1, path).split(sep).join('/');

async function snapshotTree(rootRelative, entries) {
	const walk = async (dir) => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name);
			const key = toRel(absolute);
			const info = await lstat(absolute, { bigint: true });
			const record = { mtimeNs: info.mtimeNs.toString(), mode: Number(info.mode) };
			if (entry.isDirectory()) {
				record.type = 'dir';
				entries[key] = record;
				await walk(absolute);
			} else if (entry.isFile()) {
				record.type = 'file';
				record.sha256 = sha256(await readFile(absolute));
				entries[key] = record;
			}
		}
	};
	await walk(join(S1, rootRelative));
}

async function buildSnapshot() {
	const entries = {};
	for (const root of PROTECTED_ROOTS) await snapshotTree(root, entries);
	return entries;
}

async function runSnapshot() {
	const entries = await buildSnapshot();
	await mkdir(dirname(snapshotPath), { recursive: true });
	await writeFile(snapshotPath, JSON.stringify(entries, null, 2) + '\n');
	const files = Object.values(entries).filter((entry) => entry.type === 'file').length;
	console.log(JSON.stringify({ ok: true, entries: Object.keys(entries).length, files }, null, 2));
}

async function runVerify() {
	const expected = JSON.parse(await readFile(snapshotPath, 'utf8'));
	const currentFixture = {};
	await snapshotTree('fixtures/legacy-vault-readonly', currentFixture);
	const expectedFixtureKeys = Object.keys(expected).filter((key) => key.startsWith(FIXTURE_ROOT));
	assert.deepEqual(Object.keys(currentFixture).sort(), expectedFixtureKeys.sort(), '静态夹具文件集合发生变化');
	let checkedFiles = 0;
	let checkedEntries = 0;
	for (const [key, record] of Object.entries(expected)) {
		const actual = key.startsWith(FIXTURE_ROOT)
			? currentFixture[key]
			: await (async () => {
				const absolute = join(S1, key);
				const info = await lstat(absolute, { bigint: true });
				assert.equal(info.isFile(), true, '既有证据文件类型发生变化：' + key);
				return {
					type: 'file',
					mtimeNs: info.mtimeNs.toString(),
					mode: Number(info.mode),
					sha256: sha256(await readFile(absolute)),
				};
			})();
		assert.equal(actual.type, record.type, '保护对象类型发生变化：' + key);
		assert.equal(actual.mtimeNs, record.mtimeNs, '保护对象修改时间发生变化：' + key);
		assert.equal(actual.mode, record.mode, '保护对象权限发生变化：' + key);
		if (record.type === 'file') {
			assert.equal(actual.sha256, record.sha256, '保护对象内容发生变化：' + key);
			checkedFiles++;
		}
		checkedEntries++;
	}
	console.log(JSON.stringify({
		ok: true,
		snapshotEntries: Object.keys(expected).length,
		checkedEntries,
		checkedFiles,
		fixtureEntries: Object.keys(currentFixture).length,
		contentAndMtimeUnchanged: true,
	}, null, 2));
}

async function main() {
	if (mode === 'snapshot') return runSnapshot();
	if (mode === 'verify') return runVerify();
	throw new Error('用法：check-s1-fix2.mjs snapshot|verify [快照路径]');
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});