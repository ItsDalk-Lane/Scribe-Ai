import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

void test('working rows use a silent spinner and announce the same action once', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:working-row-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:working-row-host'
			? { source: 'exports.getLanguage = () => "en";', format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: WorkingRow } = await import('../components/WorkingRow');
	const html = renderToStaticMarkup(<WorkingRow override="Checking the note"
		state={{ taskId: 'working', turn: 1, status: 'running', messages: [], pendingCalls: [] }}/>);
	assert.equal((html.match(/role="status"/gu) ?? []).length, 1);
	assert.match(html, /<span aria-hidden="true" class="scribe-ui-spinner"><svg class="scribe-working-pulse" viewBox="0 0 24 24" fill="none" aria-hidden="true">/u);
	assert.equal((html.match(/class="scribe-working-pulse-dot"/gu) ?? []).length, 9);
	assert.equal((html.match(/data-core=""/gu) ?? []).length, 1);
	assert.match(html, /<span class="scribe-working-shimmer" aria-hidden="true">Checking the note<\/span>/u);
	assert.match(html, /<span class="scribe-working-announcement">Checking the note<\/span>/u);

	const paused = renderToStaticMarkup(<WorkingRow override="Still working"
		state={{ taskId: 'working', turn: 1, status: 'running', messages: [], pendingCalls: [],
			createdAt: 1_000, waitingForMailbox: true, mailboxWaitStartedAt: 4_200, mailboxWaitMs: 1_000 }}/>);
	assert.match(paused, /class="scribe-working-elapsed" aria-hidden="true">2\.2s<\/span>/u);
	assert.match(paused, /class="scribe-working-announcement">Waiting for subagent messages<\/span>/u);
	assert.doesNotMatch(paused, /scribe-ui-spinner|scribe-working-shimmer|Still working/u);
});
