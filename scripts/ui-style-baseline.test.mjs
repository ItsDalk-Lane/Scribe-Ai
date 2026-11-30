import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runUiCheck } from './check-ui-style.mjs';
import { baselinePath, evaluateStyleBaseline, writeStyleBaseline } from './ui-style-baseline.mjs';

function css(tokens = '', ui = '') {
	return ['/* @scribe-tokens:start */', tokens, '/* @scribe-tokens:end */',
		'/* @scribe-ui:start */', ui, '/* @scribe-ui:end */'].join('\n');
}

async function fixture(t) {
	const root = await mkdtemp(path.join(tmpdir(),'scribe-ratchet-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.invalid',
		'-c','commit.gpgSign=false','-c','core.hooksPath=.git/no-hooks',...args], { cwd:root, stdio:'pipe' });
	git('init', '--quiet');
	const write = (file, text) => writeFile(path.join(root, file), text);
	const read = file => readFile(path.join(root, file), 'utf8');
	const digest = async () => createHash('sha256').update(await read(baselinePath)).digest('hex');
	await Promise.all(['scripts','src/ui','docs/ui'].map(dir => mkdir(path.join(root,dir), { recursive:true })));
	await write('manifest.json', '{"version":"1.0.4"}\n');
	await write('versions.json', '{"1.0.4":"1.11.4"}\n');
	git('add','manifest.json','versions.json');
	git('commit','--quiet','-m','fixture branch base');
	await write('docs/ui/frozen-paths.txt',git('rev-parse','HEAD').toString()+'manifest.json\nversions.json\n');
	git('add','docs/ui/frozen-paths.txt');
	git('commit','--quiet','-m','approved list');
	await write('scripts/ui-copy-baseline.txt','');
	await write('styles.css',css());
	await write('src/view.tsx','const a = <button/>;');
	const run = async (updateBaseline = false, auditRefactor = false) => {
		const lines = [];
		const record = message => lines.push(message);
		const ok = await runUiCheck(root, { updateBaseline, auditRefactor, output:{log:record,warn:record,error:record} });
		return { ok, text:lines.join('\n') };
	};
	return { root, write, read, digest, git, run };
}

test('only explicit initialization creates a baseline, and an unchanged check reports zero file changes', async t => {
	const f = await fixture(t);
	await assert.rejects(f.run(), /初次生成/);
	assert.equal((await f.run(true)).ok,true);
	const baseline = JSON.parse(await f.read(baselinePath));
	assert.equal(baseline.totals.C1,1);
	assert.deepEqual(baseline.files, { 'src/view.tsx':{ C1:1 } });
	const hash = await f.digest();
	assert.match((await f.run()).text,/没有增减/);
	assert.equal(await f.digest(),hash);
});

test('moves report both file deltas; a later decrease is persisted and a rebound is refused', async t => {
	const f = await fixture(t);
	await f.run(true);
	f.git('add','--',baselinePath);
	f.git('commit','--quiet','-m','initial baseline');
	await rename(path.join(f.root,'src/view.tsx'),path.join(f.root,'src/moved.tsx'));
	const moved = await f.run();
	assert.equal(moved.ok,true);
	assert.match(moved.text,/src\/view\.tsx  C1 -1/);
	assert.match(moved.text,/src\/moved\.tsx  C1 \+1/);
	assert.equal((await f.run(true)).ok,true);
	await f.write('src/moved.tsx','const a = 1;');
	assert.equal((await f.run(true)).ok,true);
	const hash = await f.digest();
	await f.write('src/moved.tsx','const a = <button/>;');
	for (const update of [false,true]) {
		const result = await f.run(update);
		assert.equal(result.ok,false);
		assert.match(result.text,/规则总数上升 C1 0 → 1/);
		assert.match(result.text,/src\/moved\.tsx  C1 \+1/);
		assert.equal(await f.digest(),hash);
	}
});

test('a decrease of one rule cannot pay for an increase in another rule', async t => {
	const f = await fixture(t);
	await f.run(true);
	const hash = await f.digest();
	await f.write('src/view.tsx','const a = <div role="tab"/>;');
	const result = await f.run(true);
	assert.equal(result.ok,false);
	assert.match(result.text,/C1 -1 .*C4 \+1/);
	assert.equal(await f.digest(),hash);
});

test('a new legacy style site fails even with the same total and remains retired after a baseline update', async t => {
	const f = await fixture(t);
	const legacy = (...selectors) => css().replace('/* @scribe-ui:start */',
		selectors.map(selector => selector + ' { color: var(--text-normal); }').join('\n') + '\n/* @scribe-ui:start */');
	await f.write('styles.css', legacy('.scribe-first', '.scribe-second'));
	assert.equal((await f.run(true)).ok, true);
	commitFixture(f, 'record existing style sites');
	await f.write('styles.css', '\n' + legacy('.scribe-first', '.scribe-second').replaceAll('color: var', 'color:var'));
	assert.equal((await f.run()).ok, true);
	const hash = await f.digest();
	await f.write('styles.css', legacy('.scribe-first', '.scribe-new'));
	for (const update of [false, true]) {
		const result = await f.run(update);
		assert.equal(result.ok, false);
		assert.match(result.text, /styles\.css:\d+ S2 新增遗留样式违例/u);
		assert.equal(await f.digest(), hash);
	}
	await f.write('styles.css', legacy('.scribe-first'));
	assert.equal((await f.run(true)).ok, true);
	commitFixture(f, 'retire one style site');
	await f.write('styles.css', legacy('.scribe-first', '.scribe-second'));
	assert.equal((await f.run()).ok, false);
	f.git('checkout', 'HEAD^', '--', baselinePath);
	assert.match((await f.run()).text, /逐处遗留样式基线扩大/u);
});

test('native setting counts can rise and fall even after a lower count was committed', async t => {
	const f = await fixture(t);
	assert.equal((await f.run(true)).ok, true);
	commitFixture(f, 'zero native settings');
	const file = 'src/settings.ts';
	await f.write(file, "import { Setting } from 'obsidian'; new Setting(host);");
	const increase = await f.run();
	assert.equal(increase.ok, true);
	assert.match(increase.text, /src\/settings\.ts  C2 \+1 \(0 → 1\)/);
	assert.equal(JSON.parse(await f.read(baselinePath)).totals.C2, 0);
	assert.equal((await f.run(true)).ok, true);
	assert.equal(JSON.parse(await f.read(baselinePath)).totals.C2, 1);
	commitFixture(f, 'one native setting');
	assert.equal((await f.run()).ok, true);
	await f.write(file, '');
	const decrease = await f.run(true);
	assert.equal(decrease.ok, true);
	assert.match(decrease.text, /src\/settings\.ts  C2 -1 \(1 → 0\)/);
	assert.equal(JSON.parse(await f.read(baselinePath)).totals.C2, 0);
});

test('primitive CSS, shared source and token violations fail both checks and writes, even with fewer legacy findings', async t => {
	const f = await fixture(t);
	await f.run(true);
	const hash = await f.digest();
	await f.write('docs/ui/obsidian-vars.txt','--known\n');
	await f.write('styles.css',css('body { --scribe-x:var(--unknown); }','.scribe-ui {color:red;}'));
	await f.write('src/ui/control.tsx','const a = <button style={{color:"red"}}/>;');
	await f.write('src/view.tsx','');
	for (const update of [false,true]) {
		const result = await f.run(update);
		assert.equal(result.ok,false);
		assert.match(result.text,/styles\.css:\d+ S7 \[tokens\]/);
		assert.match(result.text,/styles\.css:\d+ S1 \[ui\]/);
		assert.match(result.text,/src\/ui\/control\.tsx:\d+ S8 \[ui\]/);
		assert.match(result.text,/src\/view\.tsx  C1 -1/);
		assert.equal(await f.digest(),hash);
	}
	const evaluation = await evaluateStyleBaseline(f.root,[{file:'styles.css',zone:'ui',line:1,rule:'S1',message:'red'}]);
	assert.equal(evaluation.current.totals.S1,0);
	assert.deepEqual(evaluation.current.files,{});
	await assert.rejects(writeStyleBaseline(evaluation),/不能写入/);
});

test('bad JSON, missing rules and inconsistent or negative counts cannot replace the baseline', async t => {
	const f = await fixture(t);
	await f.run(true);
	const original = JSON.parse(await f.read(baselinePath));
	for (const corrupt of ['{"totals":', '{}', JSON.stringify({...original, files:{}}),
		JSON.stringify({...original, totals:{ C1:1 }}),
		JSON.stringify({...original, files:{'src/view.tsx':{C1:-1}}}),
		JSON.stringify({...original, files:{'src/ui/new.tsx':{C1:1}}})]) {
		await f.write(baselinePath,corrupt);
		await assert.rejects(f.run(true),/JSON|不完整/);
		assert.equal(await f.read(baselinePath),corrupt);
	}
});

test('removing a staged or committed baseline cannot reset the ceiling, including a committed deletion', async t => {
	const f = await fixture(t);
	await f.run(true);
	f.git('add',baselinePath);
	await rm(path.join(f.root,baselinePath));
	await assert.rejects(f.run(true),/不能重新初始化/);
	f.git('commit','--quiet','-m','initial baseline');
	await assert.rejects(f.run(true),/不能重新初始化/);
	f.git('add','-u','--',baselinePath);
	await assert.rejects(f.run(true),/不能重新初始化/);
	f.git('commit','--quiet','-m','delete baseline');
	await assert.rejects(f.run(true),/不能重新初始化/);
	await assert.rejects(f.read(baselinePath),{code:'ENOENT'});
});

test('manually raising a committed ceiling is rejected before the file is written', async t => {
	const f = await fixture(t);
	await f.run(true);
	f.git('add',baselinePath);
	f.git('commit','--quiet','-m','initial baseline');
	const raised = JSON.parse(await f.read(baselinePath));
	raised.totals.C1 = raised.files['src/view.tsx'].C1 = 2;
	await f.write(baselinePath,JSON.stringify(raised));
	await f.write('src/view.tsx','const a = <><button/><button/></>;');
	const hash = await f.digest();
	const result = await f.run(true);
	assert.equal(result.ok,false);
	assert.match(result.text,/高于Git 已提交的基线 C1/);
	assert.equal(await f.digest(),hash);
});

test('an evaluation cannot overwrite a newer file or persist after an intervening error', async t => {
	const f = await fixture(t);
	await f.run(true);
	const entry = {file:'src/view.tsx',zone:'legacy',line:1,rule:'C1',message:'button'};
	const stale = await evaluateStyleBaseline(f.root,[entry],true);
	const lower = await evaluateStyleBaseline(f.root,[],true);
	await writeStyleBaseline(lower);
	const hash = await f.digest();
	await assert.rejects(writeStyleBaseline(stale),/评估后基线已变化/);
	assert.equal(await f.digest(),hash);
	await assert.rejects(f.read(baselinePath + '.lock'),{code:'ENOENT'});
	await f.write('styles.css','broken stylesheet');
	await assert.rejects(f.run(true),/标记/);
	assert.equal(await f.digest(),hash);
});

function commitFixture(f, message) {
	f.git('add', '-A');
	f.git('commit', '--quiet', '-m', message);
}

async function assertCeiling(f, expected) {
	const hash = await f.digest();
	for (const update of [false, true]) {
		const result = await f.run(update);
		assert.equal(result.ok, false);
		assert.match(result.text, expected);
		assert.equal(await f.digest(), hash);
	}
}

test('a committed increase and a deleted then recreated baseline cannot replace a lower ceiling', async t => {
	const f = await fixture(t);
	await f.run(true);
	commitFixture(f, 'one button');
	const original = JSON.parse(await f.read(baselinePath));
	original.totals.C1 = original.files['src/view.tsx'].C1 = 2;
	await f.write(baselinePath, JSON.stringify(original));
	await f.write('src/view.tsx', 'const a = <><button/><button/></>;');
	commitFixture(f, 'two buttons with raised baseline');
	await assertCeiling(f, /Git 已提交的基线 C1 1 → 2/);

	f.git('rm', '--quiet', baselinePath);
	f.git('commit', '--quiet', '-m', 'remove baseline');
	await mkdir(path.join(f.root, 'scripts'), { recursive: true });
	await f.write(baselinePath, JSON.stringify(original));
	commitFixture(f, 'restore raised baseline');
	await assertCeiling(f, /Git 已提交的基线 C1 1 → 2/);
});

test('a merge retaining its first parent still observes the lower count on the merged branch', async t => {
	const f = await fixture(t);
	await f.run(true);
	commitFixture(f, 'one button');
	const first = f.git('branch','--show-current').toString().trim();
	f.git('switch', '--quiet', '-c', 'reduced-count');
	await f.write('src/view.tsx', 'const a = <div/>;');
	assert.equal((await f.run(true)).ok, true);
	commitFixture(f, 'zero buttons');
	f.git('switch', '--quiet', first);
	f.git('merge', '--quiet', '--no-ff', '-s', 'ours', 'reduced-count', '-m', 'keep first-parent baseline');
	await assertCeiling(f, /Git 已提交的基线 C1 0 → 1/);
});

test('a shallow clone cannot establish either a check or an update ceiling', async t => {
	const f = await fixture(t);
	await f.run(true);
	commitFixture(f, 'first baseline');
	f.git('commit', '--quiet', '--allow-empty', '-m', 'tip');
	const clone = await mkdtemp(path.join(tmpdir(), 'scribe-shallow-'));
	t.after(() => rm(clone, { recursive: true, force: true }));
	f.git('clone', '--quiet', '--depth=1', '--no-local', f.root, clone);
	const original = await readFile(path.join(clone, baselinePath), 'utf8');
	for (const update of [false, true]) {
		await assert.rejects(evaluateStyleBaseline(clone, [], update), /浅克隆.*完整历史/);
		assert.equal(await readFile(path.join(clone, baselinePath), 'utf8'), original);
	}
});

test('release version changes pass the UI gate and fail the refactor audit without writing a reduced baseline', async t => {
	const f = await fixture(t);
	assert.equal((await f.run(true)).ok, true);
	await f.write('src/view.tsx', '');
	await f.write('manifest.json', '{"version":"1.0.5"}\n');
	await f.write('versions.json', '{"1.0.4":"1.11.4","1.0.5":"1.11.4"}\n');
	assert.equal((await f.run()).ok, true);
	const hash = await f.digest();
	for (const update of [false, true]) {
		const audit = await f.run(update, true);
		assert.equal(audit.ok, false);
		assert.match(audit.text, /禁改路径发生变化 manifest\.json/);
		assert.match(audit.text, /禁改路径发生变化 versions\.json/);
		assert.equal(await f.digest(), hash);
	}
});
