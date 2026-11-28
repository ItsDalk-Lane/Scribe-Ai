import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkDictionaries } from './ui-copy-dictionaries.mjs';

test('language resources are compared with the branch base, including changes only in the index', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-copy-'));
	t.after(() => rm(root, {recursive:true,force:true}));
	const git = (...args) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@example.invalid',
		'-c','commit.gpgSign=false','-c','core.hooksPath=.git/no-hooks',...args], {cwd:root, encoding:'utf8'});
	const file = 'src/interaction/slashCommandMeta.ts';
	const original = 'export const labels = ["命令"];\n';
	await mkdir(path.join(root,'src/interaction'), {recursive:true});
	await writeFile(path.join(root,file),original);
	git('init','--quiet'); git('add',file); git('commit','--quiet','-m','fixture');
	const base = git('rev-parse','HEAD').trim();
	assert.deepEqual(checkDictionaries(root,base),[]);
	await writeFile(path.join(root,file),'export const labels = ["另一个名称"];\n');
	assert.deepEqual(checkDictionaries(root,base),['集中语言文件已变更 ' + file]);
	git('add',file);
	await writeFile(path.join(root,file),original);
	assert.deepEqual(checkDictionaries(root,base),['集中语言文件已变更 ' + file]);
});
