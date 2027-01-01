import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { glob, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const moved = ['chatGoal', 'chatPlan', 'goalNoteEvidence'];
const retired = new Set(moved.map(name => path.resolve('src/interaction', name)));
const rules = new Set([...moved, 'markdownLiterals'].map(name => path.resolve('src/orchestration', name + '.ts')));

void test('目标和计划规则由业务层共享，所有入口包括类型引用都已迁出旧界面路径', async () => {
	for (const file of retired) assert.ok(!existsSync(file + '.ts'), file);
	for (const file of rules) assert.ok(existsSync(file), file);
	const violations = [];
	for await (const file of glob('src/**/*.{ts,tsx}')) {
		const shared = rules.has(path.resolve(file));
		const source = await readFile(file, 'utf8');
		for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
			const local = fileName.startsWith('.');
			const target = local ? path.resolve(path.dirname(file), fileName).replace(/\.[jt]sx?$/u, '') : fileName;
			const ui = local ? /^(?:interaction|ui)(?:[/\\]|$)/u.test(path.relative('src', target))
				: /^(?:react|react-dom|obsidian|@base-ui\/react)(?:\/|$)/u.test(target);
			if (retired.has(target) || (shared && ui)) violations.push(`${file} -> ${fileName}`);
		}
	}
	assert.deepEqual(violations, []);
});
