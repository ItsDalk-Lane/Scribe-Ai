// 单列的请求边界探针。工具回执是虚构数据，不计入完整任务数。
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createContextBuilder, taskMessage } from '../../../../src/orchestration/context/contextBuilder';
import { createRunPromptContext } from '../../../../src/orchestration/context/promptContext';
import { promptText } from '../../../../src/orchestration/context/promptXml';
import { createRunContext } from '../../../../src/orchestration/runContext';
import { createTask } from '../../../../src/orchestration/taskManager';
import { fixture } from '../../../../src/runtime/tests/agentFixture';
import { createToolLayer } from '../../../../src/tools';

const [, , policy, variant] = process.argv;
const trial = variant === 'candidate';

async function guards() {
	const cleanup = [];
	const { app, cwd } = await fixture({ after: fn => cleanup.push(fn) });
	const files = [{ path: 'sums/part1.json' }];
	const sample = join(cwd, files[0].path);
	const body = '{"cost":321,"label":"DO_NOT_SEND_VALUE"}';
	app.vault.getFolderByPath = () => ({ children: files });
	app.internalPlugins = { getEnabledPluginById: () => true };
	app.workspace = { getActiveFile: () => null, getLeavesOfType: () => assert.fail('组装阶段不得枚举页面') };
	const layer = createToolLayer(undefined, undefined, undefined, undefined, app);
	let enabled = true;
	const builder = createContextBuilder(layer.registry, app, () => enabled);
	const receipt = (name, input, result, fields = {}) => [
		{ role: 'assistant', content: '', toolCalls: [{ id: 'fixture', name, input }] },
		{ role: 'tool', toolName: name, toolCallId: 'fixture', content: JSON.stringify(result), ...fields },
	];
	const probe = async (instruction, { rest = [], forbid, intent, conversationKind, refs = [] } = {}) => {
		const task = createTask({ conversationId: 'route-guard', instruction, intent, conversationKind, refs });
		const ctx = await createRunContext(task, { cwd, model: { providerId: 'offline', model: 'local' },
			signal: new AbortController().signal, observer: {} }, app.vault.configDir, () => true, false, 'ask');
		ctx.promptContext = createRunPromptContext([], undefined, () => Promise.resolve());
		ctx.chatTasks = { list: async () => [] };
		const allowed = ctx.permissions.canCallTool.bind(ctx.permissions);
		ctx.permissions.canCallTool = tool => tool.name !== forbid && allowed(tool);
		const request = await builder.build(ctx, [taskMessage(task.request), ...rest], 128_000);
		const names = request.tools.map(tool => tool.name);
		const text = request.messages.map(promptText).join('\n');
		assert.ok(names.length <= 20);
		assert.ok(text.includes(instruction));
		assert.doesNotMatch(text, /DO_NOT_SEND_VALUE/u);
		if (forbid) assert.ok(!names.includes(forbid));
		return { request, names, text, ctx };
	};
	try {
		await mkdir(join(cwd, 'sums'));
		await writeFile(sample, body);
		const instruction = '请汇总「sums」目录的所有数据文件。合计 cost 的值。只读。';
		if (policy === 'M2') {
			const current = await probe(instruction);
			assert.match(current.text, /Attached data shape/u);
			assert.ok(current.names.includes('run_code') && current.names.includes('search_tools'));
			await current.request.beforeSend('https://model.test/chat');
			current.ctx.permissions.canCallTool = tool => tool.name !== 'Read';
			await assert.rejects(current.request.beforeSend('https://model.test/chat'));
			const changed = await probe(instruction);
			await writeFile(sample, '{"different":true}');
			await assert.rejects(changed.request.beforeSend('https://model.test/chat'));
			await writeFile(sample, body);
			for (const forbid of ['Glob', 'Read', 'run_code']) {
				const limited = await probe(instruction, { forbid });
				assert.doesNotMatch(limited.text, /Attached data shape/u);
				assert.ok(!limited.request.calculationDelivery);
			}
			for (const suffix of ['禁止使用脚本。', '不要通过终端或运行脚本。', 'Do not use scripts.']) {
				const limited = await probe(instruction + suffix);
				assert.doesNotMatch(limited.text, /Attached data shape/u);
				if (trial) assert.ok(!limited.names.includes('run_code'));
			}
			const other = await probe('请检查「sums」目录的全部文件。合计 cost 的值。只读。');
			if (trial) {
				assert.deepEqual(current.names, other.names);
				assert.ok(current.names.includes('Read'));
				const sandbox = current.request.tools.find(tool => tool.name === 'run_code');
				assert.match(sandbox.description, /data\.values \(records\).*row\.value for fields/u);
				assert.ok(!current.names.includes('Write'));
			}
			const explicit = await probe('请用 run_code 检查指定文件。');
			assert.ok(explicit.names.includes('run_code'));
			const example = await probe('请校验「sums」里的数据。只读。', { refs: files });
			assert.match(example.text, /Attached data shape/u);
			if (trial) for (const name of ['Read', 'ReadFiles', 'Glob', 'run_code']) assert.ok(example.names.includes(name));
			for (const failure of ['Compilation failed.', 'Missing column.', '无法读取。']) {
				const failed = await probe(instruction, { rest: receipt('run_code',
					{ source: { path: 'sums' }, code: 'return []' }, failure, { isError: true }) });
				assert.ok(!failed.request.calculationDelivery);
				if (trial) {
					assert.deepEqual(failed.names, current.names);
					assert.doesNotMatch(failed.text, /Correct the script directly|No valid answer yet/u);
				}
			}
		} else {
			const ordinary = await probe('举例说明归档与恢复的差别。');
			const listed = await probe('请查看当前页面名称。');
			const direct = await probe('请列出浏览器标签。');
			assert.ok(direct.names.includes('BrowserRead'));
			if (trial) {
				assert.deepEqual(ordinary.names, listed.names);
				assert.deepEqual(listed.names, direct.names);
				assert.ok(ordinary.names.includes('TaskList'));
				assert.ok(!ordinary.names.includes('BrowserAct'));
				assert.ok(!ordinary.names.includes('BrowserExtract'));
				assert.ok(!ordinary.names.includes('TaskCreate'));
			}
			for (const options of [{ intent: 'plan' }, { conversationKind: 'dialog' }]) {
				const restricted = await probe('在浏览器打开 https://book.test 。', options);
				assert.ok(!restricted.names.some(name => name.startsWith('Browser')));
			}
			for (const text of ['不使用浏览器。读取本地文件。', 'Do not use the browser. Read the file.']) {
				const local = await probe(text);
				assert.ok(local.names.includes('Read'));
				assert.ok(!local.names.some(name => name.startsWith('Browser')));
			}
			const link = '请打开网页 https://book.test/chapters 。';
			const opening = await probe(link);
			assert.ok(opening.names.includes('BrowserAct'));
			if (trial) for (const name of ['BrowserRead', 'BrowserAct']) {
				const tool = opening.request.tools.find(entry => entry.name === name);
				assert.match(tool.description, /login walls, paywalls or verification gates without bypassing/u);
			}
			await probe(link, { forbid: 'BrowserRead' });
			await probe(link, { forbid: 'BrowserAct' });
			const page = { tab: 'tab-1', source: 'https://book.test/chapters' };
			for (const extra of [{}, { isError: true }, { skipped: true }, { incomplete: true }, { truncated: true }]) {
				const observed = await probe('查看页面内容。', { rest: receipt('BrowserRead', { tab: 'tab-1' }, page, extra) });
				if (trial) assert.equal(observed.names.includes('BrowserExtract'), !Object.keys(extra).length);
			}
			const tabs = await probe('列出可访问的标签。', { rest: receipt('BrowserRead', {}, { tabs: [page] }) });
			if (trial) {
				assert.ok(tabs.names.includes('BrowserAct'));
				assert.ok(!tabs.names.includes('BrowserExtract'));
				const staged = await probe('继续核对。', { rest: receipt('BrowserExtract', {}, { staged: true }) });
				assert.ok(staged.names.includes('BrowserMerge'));
			}
			enabled = false;
			const disabled = await probe(link);
			assert.ok(!disabled.names.some(name => name.startsWith('Browser')));
			if (trial) {
				const stale = await probe('使用 BrowserRead 。', { rest: receipt('BrowserRead', {}, { tabs: [page] }) });
				assert.ok(!stale.names.some(name => name.startsWith('Browser')));
			}
		}
	} finally {
		layer.disposeBrowser();
		for (const fn of cleanup.reverse()) await fn();
	}
}
guards().catch(error => { console.error(error); process.exitCode = 1; });
