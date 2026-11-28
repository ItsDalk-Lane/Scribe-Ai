import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectProject } from './check-ui-style.mjs';

test('project scanner joins runtime geometry, source ownership, and the optional host variable list', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-style-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root,'src/ui'), { recursive: true });
	await mkdir(path.join(root,'docs/ui'), { recursive: true });
	await writeFile(path.join(root,'src/view.tsx'), "const view = <button style={{'--scribe-width': measured}} />;");
	await writeFile(path.join(root,'src/ui/button.tsx'), 'const view = <button style={{color: tone}} />;');
	await writeFile(path.join(root,'styles.css'), [
		'/* @scribe-tokens:start */','body { --scribe-fg: var(--text-normal); }','/* @scribe-tokens:end */',
		'.scribe-view { width: var(--scribe-width); }','/* @scribe-ui:start */',
		'.scribe-ui .scribe-button { color: var(--scribe-fg); }','/* @scribe-ui:end */',
	].join('\n'));
	const missing = await collectProject(root);
	assert.deepEqual(missing.findings.map(f => [f.file,f.rule,f.zone]), [
		['src/ui/button.tsx','S8','ui'], ['src/view.tsx','C1','legacy'],
	]);
	assert.equal(missing.warnings.length,1);
	await writeFile(path.join(root,'docs/ui/obsidian-vars.txt'), '--text-normal\n');
	assert.equal((await collectProject(root)).warnings.length,0);
	await writeFile(path.join(root,'docs/ui/obsidian-vars.txt'), '--different\n');
	assert.ok((await collectProject(root)).findings.some(f => f.rule === 'S7' && f.zone === 'tokens'));
});
