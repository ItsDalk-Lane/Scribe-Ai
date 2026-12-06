import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectProject } from './check-ui-style.mjs';

test('project scanner checks runtime geometry, source ownership, and host variables for the supported minimum', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-style-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root,'src/ui'), { recursive: true });
	await mkdir(path.join(root,'docs/ui'), { recursive: true });
	await writeFile(path.join(root, 'manifest.json'), '{"minAppVersion":"1.11.4"}');
	await writeFile(path.join(root,'src/view.tsx'), "const view = <button style={{'--scribe-width': measured}} />;");
	await writeFile(path.join(root,'src/ui/button.tsx'), 'const view = <button style={{color: tone}} />;');
	const css = [
		'/* @scribe-tokens:start */','body { --scribe-fg: var(--text-normal); }','/* @scribe-tokens:end */',
		'.scribe-view { width: var(--scribe-width); }','/* @scribe-ui:start */',
		'.scribe-ui .scribe-button { color: var(--scribe-fg); }','/* @scribe-ui:end */',
	].join('\n');
	const stylesheet = path.join(root, 'styles.css');
	const hostList = path.join(root, 'docs/ui/obsidian-vars.txt');
	await writeFile(stylesheet, css);
	await assert.rejects(collectProject(root), { code: 'ENOENT', path: hostList });
	await writeFile(hostList, '# Obsidian 1.11.4\n--text-normal\n?--conditional\n');
	const current = await collectProject(root);
	assert.deepEqual(current.findings.map(f => [f.file,f.rule,f.zone]), [
		['src/ui/button.tsx','S8','ui'], ['src/view.tsx','C1','legacy'],
	]);
	assert.equal(current.warnings.length, 0);
	for (const [reference, messages] of [
		['var(--conditional, var(--text-normal))', []],
		['var(--conditional)', ['条件宿主变量缺少回退值 --conditional']],
		['var(--conditional, /* empty */)', ['条件宿主变量缺少回退值 --conditional']],
		['var(--conditional, var(--unknown, blue))', ['宿主清单未定义 --unknown']],
	]) {
		await writeFile(stylesheet, css.replace('var(--text-normal)', reference));
		const { findings } = await collectProject(root);
		assert.deepEqual(findings.filter(f => f.rule === 'S7' && f.zone === 'tokens').map(f => f.message), messages);
	}
	await writeFile(path.join(root, 'manifest.json'), '{"minAppVersion":"1.12.0"}');
	await assert.rejects(collectProject(root), /最低支持版本 1\.12\.0/);
});

test('shared controls need a rendered gallery example rather than an unused import or a detached sample', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-gallery-coverage-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root, 'src/ui'), { recursive: true });
	await mkdir(path.join(root, 'dev'));
	await mkdir(path.join(root, 'docs/ui'), { recursive: true });
	const put = (file, text) => writeFile(path.join(root, file), text);
	await put('manifest.json', '{"minAppVersion":"1.11.4"}');
	await put('docs/ui/obsidian-vars.txt', '# Obsidian 1.11.4\n--text-normal\n');
	await put('styles.css', ['/* @scribe-tokens:start */', '/* @scribe-tokens:end */',
		'/* @scribe-ui:start */', '/* @scribe-ui:end */'].join('\n'));
	await put('src/ui/Example.tsx', 'export const Example = () => <button/>;\nexport type Props = {};');
	await put('dev/Samples.tsx', "import { Example as Probe } from '../src/ui/Example'; export const Sample = () => <Probe/>;");
	const rootFile = 'dev/GalleryContent.tsx';
	await put(rootFile, "import { Sample } from './Samples'; export const GalleryContent = () => <div/>;");
	assert.match((await collectProject(root)).galleryErrors.join('\n'), /Example.*缺少/u);
	await put(rootFile, "import { Sample } from './Samples'; export const GalleryContent = () => <Sample/>;");
	assert.deepEqual((await collectProject(root)).galleryErrors, []);
});
