import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { ComponentProps, ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ContextUsage } from '../chatMetrics';
import type MetricPopover from '../components/MetricPopover';

void test('context window keeps MCP and memory sources collapsed until the reader expands them', async (t) => {
	const hooks = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:obsidian' } : next(id, context),
		load: (url, context, next) => url === 'test:obsidian'
			? { shortCircuit: true, format: 'commonjs', source: "exports.getLanguage = () => 'zh-CN';" } : next(url, context),
	});
	t.after(() => hooks.deregister());
	const { ContextMetric } = await import('../components/ContextMetric');
	const context: ContextUsage = { prompt: 5_000, capacity: 1_000_000, remaining: 895_000, percent: 0.5, breakdown: {
		weights: { mcpTools: 2_000, memoryFiles: 1_500, systemPrompt: 1_500 },
		mcpTools: [{ name: 'web-reader / webReader', weight: 2 }],
		memoryFiles: [{ name: 'MEMORY.md', weight: 1 }],
		reserved: 100_000,
	} };
	const widget: ReactElement<ComponentProps<typeof MetricPopover>> = ContextMetric({ context });
	const tags = [...renderToStaticMarkup(widget.props.children).matchAll(/<details\b[^>]*>/gu)].map(([tag]) => tag);
	// The headline stays open; each source list waits for the reader.
	assert.ok(tags.some(tag => tag.includes('scribe-context-window-details') && /\sopen=""/u.test(tag)));
	assert.deepEqual(tags.filter(tag => tag.includes('scribe-context-source-details')), [
		'<details class="scribe-context-source-details">', '<details class="scribe-context-source-details">',
	]);
});
