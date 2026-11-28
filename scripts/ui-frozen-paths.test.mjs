import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkFrozenPaths } from './ui-frozen-paths.mjs';

const list = 'docs/ui/frozen-paths.txt';

async function fixture(t) {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-frozen-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
		'-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks', ...args], { cwd: root, encoding: 'utf8' }).trim();
	const write = (file, contents) => writeFile(path.join(root, file), contents);
	await mkdir(path.join(root, 'src/locked'), { recursive: true });
	await mkdir(path.join(root, 'docs/ui'), { recursive: true });
	git('init', '-q');
	await write('src/locked/nested.ts', 'initial');
	await write('src/single.ts', 'initial');
	git('add', 'src');
	git('commit', '-qm', 'branch base');
	const base = git('rev-parse', 'HEAD');
	const approved = [base, '# Approved paths', 'src/locked/', 'src/single.ts', ''].join('\n');
	await write(list, approved);
	git('add', list);
	git('commit', '-qm', 'reviewed freeze');
	return { root, write, git, base, approved, check: () => checkFrozenPaths(root) };
}

test('allows edits outside the freeze and comment updates, including a similarly named directory', async t => {
	const f = await fixture(t);
	await mkdir(path.join(f.root, 'src/locked-extra'));
	await f.write('src/locked-extra/free.ts', 'new');
	await f.write(list, f.approved.replace('Approved paths', 'Human confirmed'));
	assert.deepEqual(await f.check(), []);
});

test('detects tracked, deleted, renamed and untracked files inside protected scopes', async t => {
	const f = await fixture(t);
	await rename(path.join(f.root, 'src/locked/nested.ts'), path.join(f.root, 'src/renamed.ts'));
	await f.write('src/single.ts', 'changed');
	await f.write('src/locked/new.ts', 'new');
	assert.deepEqual(await f.check(), ['src/locked/nested.ts', 'src/locked/new.ts', 'src/single.ts'].map(file => '禁改路径发生变化 ' + file));
});

test('checks the index when the working file was restored and detects the resulting commit', async t => {
	const f = await fixture(t);
	await f.write('src/single.ts', 'changed');
	f.git('add', 'src/single.ts');
	await f.write('src/single.ts', 'initial');
	assert.deepEqual(await f.check(), ['禁改路径发生变化 src/single.ts']);
	f.git('commit', '-qm', 'changed when staged');
	f.git('restore', 'src/single.ts');
	assert.deepEqual(await f.check(), ['禁改路径发生变化 src/single.ts']);
});

test('refuses committed path removal, replacement of the branch base, and a missing manifest', async t => {
	const f = await fixture(t);
	await f.write(list, f.approved.replace('src/locked/\n', ''));
	f.git('add', list);
	f.git('commit', '-qm', 'alter list');
	assert.match((await f.check()).join('\n'), /禁改清单与已确认/);
	await f.write(list, f.approved.replace(f.base, f.git('rev-parse', 'HEAD')));
	assert.match((await f.check()).join('\n'), /工作区禁改清单与已确认/);
	await f.write(list, 'broken');
	await assert.rejects(f.check(), /缺少有效起点/);
	await rm(path.join(f.root, list));
	await assert.rejects(f.check(), { code: 'ENOENT' });
});
