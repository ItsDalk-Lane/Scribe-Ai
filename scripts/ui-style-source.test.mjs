import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { scanSource } from './ui-style-source.mjs';

function scan(content, file = 'src/business.tsx') {
	const options = { noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve };
	const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
	const host = ts.createCompilerHost(options);
	host.getSourceFile = name => name === file ? source : undefined;
	const program = ts.createProgram([file], options, host);
	return scanSource(file, source, program.getTypeChecker());
}

test('S8 distinguishes visual inline properties from measured geometry and CSS variable writes', () => {
	const result = scan(`
		const colors = { backgroundColor: tone };
		const view = <div style={{ ...colors, width: w, '--scribe-width': w }} />;
		el.style.boxShadow = value; el.style['fontSize'] = size;
		el.style.setProperty('z-index', z); el.style.setProperty('--scribe-height', h);
		el.setCssStyles({ borderRadius: r, top: y }); Object.assign(el.style, { color: tone });
		el.setAttribute('style', 'width: 6px; background: red');
		el.style.cssText = 'box-shadow: none'; el.style.left = x;
		const inline = el.style; inline.color = fg; el.style.setProperty('--local', '#fff');
	`);
	assert.deepEqual(result.findings.map(f => f.rule), Array(10).fill('S8'));
	assert.deepEqual([...result.runtimeVariables].sort(), ['--scribe-height','--scribe-width']);
	assert.equal(scan('<div style={{ height: measured }} />; const data = { color: text }').findings.length, 0);
	assert.equal(scan('<input style={{ color: fg }} />','src/ui/Input.tsx').findings[0].zone, 'ui');
});

test('C1 counts JSX and DOM form controls and excludes ordinary markup, comments and shared implementations', () => {
	const input = `<button />; <input />; <select />; <textarea />;
		el.createEl('input'); document.createElement('button'); React.createElement('select');
		<div/>; '<input />'; /* <button /> */ <Button />; el.createEl('option');`;
	assert.equal(scan(input).findings.filter(f => f.rule === 'C1').length,7);
	assert.equal(scan(input,'src/ui/button.tsx').findings.length,0);
});

test('C2 counts host controls, including imported aliases, independently of presentational lookalikes', () => {
	assert.deepEqual(scan(`import { Setting as Row, ButtonComponent } from 'obsidian';
		new Row(host); new ButtonComponent(host); new Component(); new Menu(); new Notice('ok');`)
		.findings.map(f => f.message),['Setting','ButtonComponent']);
});

test('C3 exempts only the documented host mount once and checks portals', () => {
	const source = `import {createRoot as mount} from 'react-dom/client'; class Chat { onOpen() { mount(this.contentEl); mount(this.contentEl); } } createPortal(children, host)`;
	assert.deepEqual(scan(source,'src/interaction/ChatView.tsx').findings.map(f => f.message),['createRoot','createPortal']);
	assert.equal(scan(source).findings.length,3);
});

test('C4 finds JSX, spread, Obsidian and DOM role assignments while ignoring presentation and domain data', () => {
	const source = `const attrs = {role: 'listbox'}; <div {...attrs} />; <button role="switch"/>;
		el.createEl('div', { attr: { role: 'menu' }}); el.createDiv({ attr: {role:'tab'}});
		el.setAttribute('role','combobox'); el.role = 'menu'; <section role="region"/>; const data = {role:'tab'};`;
	assert.equal(scan(source).findings.filter(f => f.rule === 'C4').length,6);
});

test('conditional spreads, fallbacks and constant property names keep their DOM meaning', () => {
	const source = `
		const fg = 'color', textSize = 'fontSize', ariaRole = 'role';
		<div style={{ ...(active && { [fg]: 'red' }) }} />;
		<div style={style ?? { [textSize]: 12 }} />;
		<div style={style || { backgroundColor: 'red' }} />;
		<div {...(open && { [ariaRole]: 'combobox' })} />;
		el.style.borderTop = '1px solid red'; el.style.borderInlineStart = '1px solid red'; el.style[fg] = 'red';
	`;
	const found = scan(source).findings.map(({rule, message}) => [rule, message]);
	assert.deepEqual(found, [
		['S8','color'], ['S8','fontSize'], ['S8','backgroundColor'], ['C4','combobox'],
		['S8','borderTop'], ['S8','borderInlineStart'], ['S8','color'],
	]);
	assert.deepEqual(scan(`
		const fg = 'width'; el.style[fg] = measure(); el.style.borderTopWidth = '1px';
		<div style={{ ...(active && { left: x }) }} />;
		<div style={style ?? { width: 10 }} />; <div {...(open && { role: 'region' })} />;
		function example(color: string) { el.style[color] = value; }
	`).findings, []);
});

test('only one renderer safety-test mount is allowed, with the exact test and argument', () => {
	const path = 'src/interaction/tests/reactDomScripts.test.ts';
	const mount = 'createRoot(mount as unknown as Element)';
	const name = 'React rejects script elements before DOM creation';
	const lines = [
		`test('another case', () => { ${mount} });`,
		`test('${name}', () => { createRoot(another); ${mount}; ${mount}; });`,
	];
	assert.deepEqual(scan(lines.join('\n'), path).findings.map(f => f.line), [1, 2, 2]);
	assert.equal(scan(lines[1], 'src/interaction/tests/another.test.ts').findings.length, 3);
});

test('role property writes distinguish plain domain records from elements', () => {
	const result = scan(`
		const record = {role: 'member'}; record.role = 'menu';
		const alias = record; alias['role'] = 'tab';
		function save(record: {role: string}) { record.role = 'listbox'; }
		function process(record: Record<string, string>) { record.role = 'tab'; }
		const el = document.createElement('div'); el.role = 'menu';
		function show(el: HTMLElement) { const key = 'role'; el[key] = 'combobox'; }
	`);
	assert.deepEqual(result.findings.map(({rule, message}) => [rule, message]), [['C4','menu'], ['C4','combobox']]);
});

test('business views cannot import Base UI controls or render new third-party JSX controls directly', () => {
	const source = [
		"import { Menu as Item } from '@base-ui/react/menu';",
		"export { Select } from '@base-ui/react/select';",
		"const control = '@base-ui/react/checkbox'; import(control);",
		"require('@base-ui/react');",
		"import type { Popover } from '@base-ui/react/popover';",
		"import * as UI from '@example/widgets'; import { Fragment } from 'react';",
		'const view = <Fragment><UI.Menu/></Fragment>;',
	].join('\n');
	assert.deepEqual(scan(source).findings.map(({ rule, zone }) => [rule, zone]), Array(5).fill(['C5', 'boundary']));
	assert.deepEqual(scan(source, 'src/ui/Menu.tsx').findings, []);
	const direction = "import { DirectionProvider } from '@base-ui/react/direction-provider';";
	const navigator = 'src/interaction/components/JumpNavigator.tsx';
	assert.deepEqual(scan(direction, navigator).findings, []);
	assert.match(scan(direction).findings[0].message, /direction-provider/u);
	assert.equal(scan(direction.replace('DirectionProvider', 'Other'), navigator).findings[0].rule, 'C5');
});
