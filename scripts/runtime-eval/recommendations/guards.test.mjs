import assert from 'node:assert/strict';
import { deliveryGap } from '../../../src/runtime/deliveryCheck';
import { defaultModules, fixture, restart, scripted } from '../../../src/runtime/tests/deliveryFixture';
import { emptyModelResponse } from '../../../src/runtime/tests/agentFixture';
import { browserTools } from '../../../src/tools/external/browserTools';

// 补充边界不进入 24 题计数。刻意让回复带有可能误判的措辞。
export function evidenceGuards() {
	const receipt = (name, input, fields, id = name) => [
		{ role: 'assistant', content: '', toolCalls: [{ id, name, input }] },
		{ role: 'tool', toolName: name, toolCallId: id, content: '', ...fields },
	];
	const gap = messages => deliveryGap('把正文保存到 展览.md。', '已保存，但只提供摘要。', messages, '.');
	const note = { file_path: '展览.md' };
	const links = receipt('Write', note, { noteChange: { path: '展览.md', after: '# 导航\n- [[展览]]' } });
	assert.match(gap(links).detail, /only headings and links/u);
	assert.match(gap(receipt('BrowserExtract', { batch: { catalogId: 'exhibit', count: 2 } })).detail, /only staged/u);
	const unknown = gap(receipt('mcp__box', {}, { isError: true, execution: { externalRequest: { state: 'uncertain' } } }));
	assert.ok(unknown.stop);
	assert.match(unknown.detail, /outcome is unknown/u);
	const committed = gap(receipt('Write', note, { execution: { fileCommitted: true, completionIssues: ['annotation'] } }));
	assert.ok(committed.stop);
	assert.match(committed.detail, /file was saved/u);
	const page = (start, end, fingerprint) => receipt('Read', note, {
		fileRead: { path: '展览.md', lineCount: 4, start, end, fingerprint },
	}, 'page-' + start);
	const pages = [...page(0, 2, 'a'), ...page(2, 4, 'b')];
	assert.match(deliveryGap('完整读取 展览.md。', '已读完。', pages, '.').detail, /line 1/u);
}

// 相同的工具窗口分别在本轮发现、下一轮使用、重开沿用和重开后撤权时核实。
export async function windowGuards() {
	const cleanup = [];
	const { app } = await fixture({ after: fn => cleanup.push(fn) });
	app.internalPlugins = { getEnabledPluginById: () => true };
	app.workspace = { getLeavesOfType: () => [], getActiveFile: () => null };
	const conversationId = 'offline-browser-window';
	const submit = async (sessions, instruction) => {
		const state = await sessions.submit({ conversationId, instruction, refs: [] }).result;
		assert.equal(state.status, 'done', state.error);
		return state;
	};
	const read = emptyModelResponse('', [{ name: 'BrowserRead', input: {}, id: 'tabs' }]);
	const open = (steps, revoke = false) => {
		const browser = browserTools(app, { getMode: () => 'split-pane' });
		cleanup.push(() => browser.dispose());
		const { service, requests } = scripted(steps);
		const { sessions } = restart(app, { service, modules: all => defaultModules(all, [browser]),
			prepare(ctx) {
				if (!revoke) return;
				const allowed = ctx.permissions.canCallTool.bind(ctx.permissions);
				ctx.permissions.canCallTool = tool => !tool.name.startsWith('Browser') && allowed(tool);
			},
		});
		cleanup.push(() => sessions.dispose());
		return { sessions, requests };
	};
	try {
		const first = open([emptyModelResponse('', [{ name: 'search_tools', input: { query: 'BrowserRead' }, id: 'find' }]),
			read, '没有标签。', read, '仍然没有标签。']);
		await submit(first.sessions, '列举可用页面。');
		await submit(first.sessions, '再核对一遍。');
		const offers = r => r.toolExecutionAllowList.includes('BrowserRead');
		assert.deepEqual(first.requests.map(offers), [false, true, true, true, true]);
		first.sessions.dispose();
		const restored = open([read, '没有标签。']);
		await submit(restored.sessions, '再查一次。');
		assert.ok(restored.requests.every(offers));
		assert.equal(first.requests[0].system, restored.requests[0].system);
		restored.sessions.dispose();
		const revoked = open([read, '权限已撤销。'], true);
		const state = await submit(revoked.sessions, '继续核对。');
		assert.ok(revoked.requests.every(r => !offers(r)));
		assert.ok(state.messages.some(m => m.toolCallId === 'tabs' && m.skipped));
		const history = revoked.requests[0].messages.find(m => m.toolCallId === 'find');
		assert.ok(history);
		assert.doesNotMatch(history.content, /BrowserRead/u);
	} finally {
		for (const fn of cleanup.reverse()) await fn();
	}
}
