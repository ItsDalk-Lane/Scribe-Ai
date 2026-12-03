import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

void test('a subagent notice renders as one collapsed row with its kind and review state', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:subagent-notice-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:subagent-notice-host'
			? { source: `exports.getLanguage = () => 'zh';
				exports.setIcon = () => {};
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);`,
				format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: SubagentNoticeRow } = await import('../components/SubagentNoticeRow');
	const html = renderToStaticMarkup(<SubagentNoticeRow app={{} as never} content="完整来稿"
		notice={{ id: 'n1', agentId: 'a1', name: 'slow', kind: 'result', review: 'pending' }}
		expanded={false} onToggle={() => {}} />);
	assert.match(html, /子助手来稿 · slow · 结果 · 待核对/u);
	assert.match(html, /aria-expanded="false"/u);
	// 默认折叠：正文要等第一次展开才挂载。
	assert.doesNotMatch(html, /完整来稿/u);
});
