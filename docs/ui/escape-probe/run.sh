#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
node --input-type=module - <<'JS'
import { build } from 'esbuild';
import ts from 'typescript';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createReactDomPlugin } from './scripts/react-dom-plugin.mjs';

const root = process.cwd();
const here = path.join(root, 'docs/ui/escape-probe');
const dir = await mkdtemp(path.join(tmpdir(), 'scribe-escape-'));
const host = path.join(dir, 'obsidian.ts');
await copyFile(path.join(here, 'host.ts.txt'), host);
// Compile the two actual React handlers with only their busy flag and stop callback supplied by the test.
async function chatHandler(file, className, state) {
	const input = await readFile(path.join(root,file),'utf8');
	const source = ts.createSourceFile(file,input,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
	let handler;
	function visit(node) {
		if (ts.isJsxOpeningElement(node)) {
			const attrs = node.attributes.properties;
			const prop = key => attrs.find(a => ts.isJsxAttribute(a) && a.name.getText(source) === key)?.initializer;
			const cls = prop('className'), event = prop('onKeyDown');
			if (cls && ts.isStringLiteral(cls) && cls.text === className && event && ts.isJsxExpression(event)) {
				if (handler) throw Error('Duplicate chat handler in ' + file);
				handler = event.expression.getText(source);
			}
		}
		ts.forEachChild(node,visit);
	}
	visit(source);
	if (!handler) throw Error('Missing chat handler in ' + file);
	return '(stop) => { ' + state + ' return ' + handler + '; }';
}
const main = await chatHandler('src/interaction/App.tsx','scribe-app','const busy = true;');
const side = await chatHandler('src/interaction/SideChatView.tsx','scribe-app scribe-side-chat','const running = {current:true}, chat = {stop};');
const fixture = (await readFile(path.join(here,'cases.tsx.txt'),'utf8'))
	.replace('/* original chat handlers */', () => 'const mainHandler=' + main + ', sideHandler=' + side + ';');
await build({
	stdin: { contents:fixture, resolveDir: root, loader: 'tsx' },
	outfile: path.join(dir, 'probe.js'), bundle: true, jsx: 'automatic', alias: { obsidian: host },
	plugins: [createReactDomPlugin(), {
		name: 'plain-queue-fixture', setup(build) {
			// This scenario opens the real queue editor without attachments or a skill catalogue.
			build.onLoad({filter: /orchestration\/context\/skills\.ts$/}, async ({path}) => {
				const source = await readFile(path,'utf8');
				const constant = /^export const INSTALLER_ID = .+;$/mu.exec(source);
				if (!constant) throw Error('Missing skill catalogue identifier');
				return {contents:constant[0], loader:'ts'};
			});
			build.onResolve({filter: /^node:/}, ({path}) => ({path,namespace:'unused-node'}));
			build.onLoad({filter: /.*/,namespace:'unused-node'}, () => ({contents:'module.exports = {};'}));
		}
	}], define: { 'process.env.NODE_ENV': '"development"' },
});
const page = path.join(dir, 'index.html');
await writeFile(page, '<!doctype html><body><pre></pre><script>addEventListener("error",e=>{const s=document.querySelector("pre");s.dataset.outcome="fail";s.textContent=e.message})</script><script src="probe.js"></script></body>');
const cases = ['editor', 'side', 'queued', 'siblings', 'nested', 'submenu', 'select'];
const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const result = spawnSync(process.execPath, [path.join(root, 'scripts/ui-probe-browser.mjs'),
	chrome, pathToFileURL(page).href, ...cases], { cwd: dir, stdio: 'inherit' });
if (result.status !== 0) throw Error('Browser failed');
console.log(dir);
for (const name of cases) {
	const html = await readFile(path.join(dir, name + '.html'), 'utf8');
	const record = /<pre\b[^>]* data-outcome="(pass|fail)"[^>]*>(.*?)<\/pre>/su.exec(html);
	console.log(name, record?.[2]);
	if (record?.[1] !== 'pass') process.exitCode = 1;
}
JS
