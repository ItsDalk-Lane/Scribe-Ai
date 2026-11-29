import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runUiCheck } from './check-ui-style.mjs';
import { collectInlineCopy, copyBaselinePath, serializeCopy } from './ui-copy.mjs';
import { baselinePath } from './ui-style-baseline.mjs';

async function fixture(t) {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-inline-'));
	t.after(() => rm(root, {recursive:true, force:true}));
	await Promise.all(['src/interaction','scripts','docs/ui'].map(dir => mkdir(path.join(root,dir), {recursive:true})));
	const write = (file, data) => writeFile(path.join(root,file), data);
	const read = file => readFile(path.join(root,file),'utf8');
	const git = (...args) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.invalid',
		'-c','commit.gpgSign=false','-c','core.hooksPath=.git/no-hooks',...args], {cwd:root, encoding:'utf8'});
	git('init','--quiet');
	await write('src/interaction/uiText.ts','export const copy = { save:"Save" };');
	git('add','src'); git('commit','--quiet','-m','dictionary base');
	await write('docs/ui/frozen-paths.txt',git('rev-parse','HEAD')+'src/interaction/uiText.ts\n');
	git('add','docs/ui/frozen-paths.txt');
	git('commit','--quiet','-m','approved list');
	await write('styles.css',['/* @scribe-tokens:start */','/* @scribe-tokens:end */','/* @scribe-ui:start */','/* @scribe-ui:end */'].join('\n'));
	const snapshot = async () => serializeCopy(await collectInlineCopy(root));
	const run = async (updateBaseline = false, auditRefactor = true) => {
		const errors = [];
		const ok = await runUiCheck(root, {updateBaseline, auditRefactor, output:{log() {},warn() {},error(e) { errors.push(e); }}});
		return {ok, errors:errors.join('\n')};
	};
	return {root, write, read, snapshot, run, git};
}

test('captures authored text, interpolations, mixed dictionaries, DOM writes and the text passed to wrappers', async t => {
	const f = await fixture(t);
	await f.write('src/controls.tsx',[
		'export function Action({label}:{label:string}) { return <button aria-label={label}/>; }',
		'export function announce(label:string) { new Notice(label); }',
	].join('\n'));
	await f.write('src/view.tsx',[
		'import {Action,announce} from "./controls";',
		'function goalText() { return chinese ? {title:"聊天目标"} : {title:"Chat goal"}; }',
		'function skillMenuText() { return {search:"Skill search"}; }',
		'const label = "Resolved constant";',
		'const attributes = {"aria-label":"From options",title:label};',
		'const el = document.createElement("input");',
		'el.title = "Late title"; el.placeholder = "Late placeholder"; el.textContent = "Visible text";',
		'const record = {title:"data only"}; record.title = "not a DOM title";',
		'host.createEl("button",{attr:attributes,text:"DOM option"});',
		'el.setAttribute("aria-label","Set attribute"); el.append("Appended text");',
		'setting.setName("Name").setDesc("Description").setPlaceholder("Host placeholder").setButtonText("Button text").setTooltip("Method tip");',
		'setTooltip(el,"Standalone tip",{delay:50}); addAction("icon must be ignored","Action tip",()=>{});',
		'const translation = tr(`你好 ${user.name}`,`Hello ${user.name}`); announce("Wrapped notice");',
		'new Notice("Notice text"); new Notice(document.createDocumentFragment());',
		'const view = <div className="visual only" role="group" title={label} placeholder="JSX placeholder">',
		'  Visible JSX\n  text <Action label="Wrapped label"/>{ok ? "Conditional body" : <span>Fallback</span>}',
		'</div>;',
	].join('\n'));
	await f.write('src/ignored.test.tsx','const t = <div title="test fixture"/>;');
	const rows = (await collectInlineCopy(f.root)).map(s => JSON.parse(s));
	for (const [kind,value] of [['text','Name'],['text','Description'],['placeholder','Host placeholder'],['title','Method tip'],
		['notice','Notice text'],['title','Late title'],['aria-label','Set attribute'],['aria-label','Wrapped label']]) {
		assert.ok(rows.some(r => r[0] === kind && r[1] === value),kind + ' ' + value);
	}
	const all = JSON.stringify(rows);
	for (const s of ['聊天目标','Chat goal','Skill search','Resolved constant','From options','Late placeholder','Visible text',
		'DOM option','Appended text','Button text','Standalone tip','Action tip','你好','Hello','user.name','Wrapped notice',
		'JSX placeholder','Visible JSX text','Conditional body','Fallback']) assert.ok(all.includes(s),s);
	for (const s of ['not a DOM title','data only','visual only','test fixture','icon must be ignored','createDocumentFragment']) assert.ok(!all.includes(s),s);
});

test('sorting preserves duplicate counts across files and source-order changes', async t => {
	const f = await fixture(t);
	const first = 'const one = <span title="same">First</span>;';
	const second = 'const two = <span title="same">Second</span>;';
	await f.write('src/view.tsx',first + '\n' + second);
	const expected = await f.snapshot();
	assert.equal(expected.split('\n').filter(line => line === '["title","same"]').length,2);
	await rename(path.join(f.root,'src/view.tsx'),path.join(f.root,'src/moved.tsx'));
	await f.write('src/moved.tsx',second); await f.write('src/split.tsx',first);
	assert.equal(await f.snapshot(),expected);
	await f.write('src/split.tsx',first.replace(' title="same"',''));
	assert.notEqual(await f.snapshot(),expected);
});

test('moving native button text or a DOM label to shared React controls preserves the authored words and their roles', async t => {
	const f = await fixture(t);
	await f.write('src/view.tsx', `setting.setButtonText("Run & close"); host.createEl("button",{text:"Save",attr:{"aria-label":"Save changes"}});`);
	const before = await f.snapshot();
	await f.write('src/controls.tsx', `export function Button({children,label}:{children:string;label?:string}) {
		return <button aria-label={label}>{children}</button>;
	}`);
	await f.write('src/view.tsx', `import {Button} from "./controls"; const v = <><Button>Run &amp; close</Button><Button label="Save changes">Save</Button></>;`);
	assert.equal(await f.snapshot(),before);
	await f.write('src/view.tsx', `import {Button} from "./controls"; const v = <><Button>Run &amp; close</Button><Button>Save changes</Button>Save</>;`);
	assert.notEqual(await f.snapshot(),before);
});

test('moving an immediate DOM title-to-label copy to a host tooltip keeps both copies checked', async t => {
	const f = await fixture(t);
	const file = 'src/view.tsx';
	const element = 'const button = document.createElement("button");';
	const value = 'enabled ? "Open" : "Closed"';
	await f.write(file, `${element} button.title = ${value}; button.setAttribute("aria-label", button.title);`);
	const original = await f.snapshot();
	const tooltip = `${element} const label = ${value}; setTooltip(button,label);`;
	await f.write(file, tooltip + ' button.setAttrs({"aria-label":label});');
	assert.equal(await f.snapshot(),original);
	await f.write(file, tooltip);
	assert.notEqual(await f.snapshot(),original, 'the authored accessible name is still protected');
	await f.write(file, tooltip.replace('setTooltip(button,label)', 'setTooltip(button,"Changed")') + ' button.setAttrs({"aria-label":label});');
	assert.notEqual(await f.snapshot(),original, 'the visible text is still protected');
	await f.write(file, `${element} button.title = ${value}; updateTitle(button); button.setAttribute("aria-label", button.title);`);
	assert.notEqual(await f.snapshot(),original, 'a call between the writes can change the title');
	await f.write(file, `${element} const other = document.createElement("button"); button.title = ${value}; other.setAttribute("aria-label", other.title);`);
	assert.notEqual(await f.snapshot(),original, 'the assigned title belongs to a different DOM receiver');
	await f.write(file, `${element.replace('const','let')} button.title = ${value}; button.setAttribute("aria-label", button.title);`);
	assert.notEqual(await f.snapshot(),original, 'a mutable receiver can be reassigned while calculating the title');
});

test('the refactor audit rejects changed words, counts and dictionaries before either baseline can be written', async t => {
	const f = await fixture(t);
	const original = 'const a = <button title="Tip">Save</button>;';
	await f.write('src/view.tsx',original);
	const copy = await f.snapshot();
	await f.write(copyBaselinePath,copy);
	assert.equal((await f.run(true)).ok,true);
	const style = await f.read(baselinePath);
	for (const [source,extra,missing] of [
		[original.replace('Save','Send'),'Send','Save'], [original.replace(' title="Tip"',''),undefined,'Tip'],
		[original.replace('title="Tip"','title="Tip" aria-label="New label"'),'New label',undefined],
	]) {
		await f.write('src/view.tsx',source.replaceAll('button','div'));
		for (const update of [false,true]) {
			const {ok,errors} = await f.run(update);
			assert.equal(ok,false);
			if (extra) assert.ok(errors.includes('文案 +1') && errors.includes(extra));
			if (missing) assert.ok(errors.includes('文案 -1') && errors.includes(missing));
			assert.equal(await f.read(copyBaselinePath),copy);
			assert.equal(await f.read(baselinePath),style);
		}
	}
	await f.write('src/view.tsx',original.replaceAll('button','div').replace('Save','Send'));
	await f.write('src/interaction/uiText.ts','export const copy = { save:"Edited" };');
	assert.equal((await f.run(false, false)).ok, true);
	assert.match((await f.run(true)).errors,/集中语言文件已变更/);
	assert.equal(await f.read(baselinePath),style);
	assert.equal(await f.read(copyBaselinePath),copy);
	await rm(path.join(f.root,copyBaselinePath));
	await assert.rejects(f.run(true),/ui-copy-baseline/);
	await assert.rejects(f.read(copyBaselinePath),{code:'ENOENT'});
	assert.equal(await f.read(baselinePath),style);
});

test('conditional prop objects and omitted arguments carry their authored labels into the snapshot', async t => {
	const f = await fixture(t);
	const source = [
		'declare const active:boolean, options:{title:string}|undefined;',
		'const fallback = {"aria-label":"备用名称"};',
		'function Button({label="保存"}:{label?:string}) {return <button aria-label={label}/>;}',
		'function Caption(label="查看"){new Notice(label);}',
		'const views = <><i {...(active && {title:"旧标题"})}/><i {...(options ?? {title:"后备标题"})}/>',
		'<i {...(options || fallback)}/><i {...(active ? {title:"开"} : {title:"关"})}/>',
		'<Button/><Button label="提交"/><Button {...(active && {label:"有限"})}/></>; Caption();',
	].join('\n');
	await f.write('src/view.tsx',source);
	const snapshot = await f.snapshot();
	for (const [kind, value] of [['title','旧标题'], ['title','后备标题'], ['aria-label','备用名称'],
		['title','开'], ['title','关'], ['aria-label','提交'], ['aria-label','有限'], ['notice','查看']]) {
		assert.ok(snapshot.includes(JSON.stringify([kind,value])),value);
	}
	assert.equal(snapshot.split('\n').filter(line => line === '["aria-label","保存"]').length,2);
	for (const value of ['旧标题','保存']) {
		await f.write('src/view.tsx',source.replace(value,'改动'));
		assert.notEqual(await f.snapshot(),snapshot,value);
	}
});

test('static helper returns are resolved at text sinks and domain methods do not supply UI copy', async t => {
	const f = await fixture(t);
	await f.write('src/label.ts','export const external=()=>` 外部  ${"模板"}\n `;');
	const source = [
		'import {external} from "./label";',
		'const suffix="深度"; function hint(){return "旧提示";}',
		'const tip=()=>`切换 ${suffix} 模式`;',
		'const obj={setName(value:string){return value;},setTooltip(value:string){return value;}};',
		'obj.setName("内部数据"); obj.setTooltip("内部配置");',
		'const views=<><input placeholder={hint()}/><i title={tip()}/><i title={external()}/></>;',
	].join('\n');
	await f.write('src/view.tsx',source);
	const snapshot = await f.snapshot();
	assert.ok(snapshot.includes('旧提示') && snapshot.includes('切换') && snapshot.includes('深度'),snapshot);
	assert.doesNotMatch(snapshot,/内部数据|内部配置/u);
	assert.ok(snapshot.includes(' 外部  ') && snapshot.includes('模板'),snapshot);
	await f.write('src/view.tsx',source.replace('旧提示','新提示'));
	assert.notEqual(await f.snapshot(),snapshot);
});

test('expression formatting does not affect snapshots while string and template whitespace does', async t => {
	const f = await fixture(t);
	const source = 'const v=<i title={active ? "开  启" : `关\n  闭${user.name}`}/>;';
	await f.write('src/view.tsx',source);
	const baseline = await f.snapshot();
	await f.write('src/view.tsx',source.replace(' ? ','\n ? ').replace(' : ','\n : ').replace('user.name','user\n .name'));
	assert.equal(await f.snapshot(),baseline);
	for (const word of ['开  启','关\n  闭']) {
		await f.write('src/view.tsx',source.replace(word,word.replace('  ',' ')));
		assert.notEqual(await f.snapshot(),baseline,word);
	}
});
