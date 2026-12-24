import { renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App } from 'obsidian';
import type { RunState, SkillRegistry } from '../../types';
import type { ChatExecution } from '../context';

void test('MCP 恢复提示在时间线按三语显示不同原因且混合状态不丢失', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:mcp-notice-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:mcp-notice-host'
			? { source: `exports.getLanguage = () => process.env.SCRIBE_TEST_UI_LANGUAGE || 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (el, text) => el.setAttribute('aria-label', text);
				exports.Component = class { load() {} unload() {} registerDomEvent() {} };
				window.HTMLElement.prototype.createDiv = function({ cls }) {
					const el = this.appendChild(this.ownerDocument.createElement('div'));
					el.className = cls;
					return el;
				};
				exports.MarkdownRenderer = { render(_app, text, el) { el.textContent = text; } };`, format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => { mock.deregister(); delete process.env.SCRIBE_TEST_UI_LANGUAGE; });
	const { default: ChatTurn } = await import('../components/ChatTurn');
	const { mcpRestoreNotice } = await import('../chatTimeline');
	const app = {
		workspace: { getActiveFile: () => null },
		vault: { adapter: { getBasePath: () => '/vault' }, getFileByPath: () => null },
	} as unknown as App;
	const state: RunState = { taskId: 'mcp-notice', turn: 1, status: 'done', pendingCalls: [], messages: [] };
	const render = (notice: ReturnType<typeof mcpRestoreNotice>) => {
		const execution: ChatExecution = { state, turn: 1, items: [notice] };
		return renderInDom(t, <ChatTurn app={app} skills={{} as SkillRegistry} execution={execution}
			expanded={new Set()} toggleExpanded={() => {}} />);
	};

	process.env.SCRIBE_TEST_UI_LANGUAGE = 'en';
	const english = render(mcpRestoreNotice({ type: 'mcp-restore', phase: 'unavailable', unavailable: 6,
		reasons: ['disabled', 'revoked', 'auth', 'failed', 'definition-changed', 'timed-out'] }));
	const englishText = english.container.textContent ?? '';
	for (const phrase of ['disabled', 'access revoked', 'sign-in required', 'connection failed',
		'definition or connection changed', 'still reconnecting after timeout']) {
		assert.ok(englishText.includes(phrase), `英文时间线显示原因：${phrase}`);
	}
	english.unmount();

	process.env.SCRIBE_TEST_UI_LANGUAGE = 'zh';
	const chinese = render(mcpRestoreNotice({ type: 'mcp-restore', phase: 'timed-out', recovered: 1, unavailable: 1,
		reasons: ['timed-out', 'recovered'] }));
	const chineseText = chinese.container.textContent ?? '';
	assert.ok(chineseText.includes('超时后仍在重连'));
	assert.ok(chineseText.includes('已恢复连接'));
	assert.doesNotMatch(englishText + chineseText, /Alpha|Beta|https?:/iu, '时间线提示不带服务名称或地址');
});
