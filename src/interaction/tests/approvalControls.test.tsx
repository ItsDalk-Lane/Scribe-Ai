import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { ApprovalResult, ToolApproval } from '../../types';

const commandScope = { shell: 'Bash', binary: '/bin/bash', sandbox: 'unrestricted', directoryId: '[1,2]', background: false, timeout: 120000 } as const;

function hostMock() {
	return registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:approval-controls-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:approval-controls-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const node = this.appendChild(this.ownerDocument.createElement('div'));
					node.className = cls;
					return node;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, label) => element.setAttribute('aria-label', label);
				exports.Scope = class {};`,
		} : next(url, context),
	});
}

void test('permission cards group the command in their own bordered area and list every applicable choice', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'shell', commandScope, title: 'Bash', target: '/work/project', after: 'npm test',
		decide: () => {},
	}} source={<span>Fixture source</span>} executionMode="ask" /></div>);
	assert.ok(view.container.textContent?.includes(text.chatApprovalLabel));
	assert.ok(view.container.textContent?.includes(text.chatApprovalHeading));
	assert.ok(view.container.textContent?.includes('Fixture source'));
	const content = view.container.querySelector('.scribe-approval-content');
	assert.ok(content);
	assert.ok(content.textContent?.includes('npm test'));
	assert.ok(view.container.textContent?.includes(text.chatShellDisclosure));
	assert.match(content.querySelector('.scribe-chat-pre')?.getAttribute('dir') ?? '', /^auto/);
	assert.equal(view.getAllByRole('radio').length, 5);
	assert.equal(view.container.querySelector('.scribe-approval-label')?.textContent, text.chatApprovalLabel);
	view.unmount();

	const access = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'access', title: 'Access files', target: '/outside/file.md',
		decide: () => {},
	}} executionMode="ask" /></div>);
	assert.equal(access.getAllByRole('radio').length, 4);
	assert.equal(access.container.querySelector('.scribe-approval-content'), null);
});

void test('vault-shell permission shows the vault sandbox scope without the unconfined warning', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const reason = 'Writes are limited to the vault and network access is disabled.';
	const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'vault-shell', commandScope: { ...commandScope, sandbox: 'vault-write' }, title: 'Bash', target: '/work/project', after: 'printf marker > evidence.md',
		reason, decide: () => {},
	}} executionMode="ask" /></div>);
	assert.ok(view.getByText(reason));
	assert.ok(!view.container.textContent?.includes(uiText().chatShellDisclosure));
	assert.equal(view.getAllByRole('radio').length, 5);
});

void test('a batch deletion card focuses the scrollable preview and confirms the full list once', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const decisions: ApprovalResult[] = [];
	const target = 'First chat · 123\nArchived chat · 456';
	const view = renderInDom(t, <ApprovalView approval={{ title: 'Delete 2 chats', target,
		decide: (decision) => decisions.push(decision),
	}} executionMode="ask" />);
	const preview = view.container.querySelector('.scribe-approval-body');
	assert.equal(preview?.querySelector('.scribe-chat-path')?.textContent, target);
	assert.equal(preview?.getAttribute('tabindex'), '0');
	assert.equal(preview?.ownerDocument.activeElement, preview);
	dispatchInDom(() => fireEvent.click(view.getByText(uiText().chatApprovalAllow)));
	assert.deepEqual(decisions, [{ allow: true }]);
});

void test('web cards name everything that leaves the device: the search query with its original question, or the link to fetch', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const mount = (approval: ToolApproval) => renderInDom(t, <div className="scribe-ui"><ApprovalView
		approval={{ ...approval, decide: () => {} }} executionMode="ask" /></div>);
	const content = (view: ReturnType<typeof mount>) => view.container.querySelector('.scribe-approval-content')?.textContent ?? '';

	const search = mount({ kind: 'web-search', title: '批准网页搜索', target: 'DeepSeek', after: 'obsidian plugin api',
		originalQuestion: 'How do I use the Obsidian plugin API?', reason: '搜索词和本轮原始问题会发送给 https://api.deepseek.com。' });
	assert.match(content(search), /Search query to send\s*obsidian plugin api\s*Original question sent with the search\s*How do I use the Obsidian plugin API\?/);
	search.unmount();

	// 没有随附原始问题时，卡片不出现这一栏。
	const plain = mount({ kind: 'web-search', title: '批准网页搜索', target: 'Tavily', after: 'obsidian plugin api', reason: '搜索词会发送给 https://api.tavily.com。' });
	assert.match(content(plain), /Search query to send\s*obsidian plugin api/);
	assert.equal(content(plain).includes('Original question sent with the search'), false);
	plain.unmount();

	const fetch = mount({ kind: 'web-fetch', title: '批准抓取网页', target: 'DeepSeek', after: 'https://docs.obsidian.md/',
		reason: '链接会发送给 https://api.deepseek.com，由对方抓取网页并返回正文。' });
	assert.match(content(fetch), /Link to fetch\s*https:\/\/docs\.obsidian\.md\//);
	assert.equal(content(fetch).includes('Search query to send'), false);
});

void test('editing a note draft previews and approves exactly the edited text', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const decisions: ApprovalResult[] = [];
	const view = renderInDom(t, <ApprovalView approval={{ title: '修改文件', target: 'note.md', editableNote: true,
		before: 'original\r\nkeep\n', after: 'proposal\r\nkeep\n', decide: result => decisions.push(result) }} />);
	const edit = () => dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Edit draft' })));
	edit();
	const input = view.getByRole('textbox', { name: 'Draft text' });
	dispatchInDom(() => fireEvent.input(input, { target: { value: 'revision\nkeep\n' } }));
	const diff = view.container.querySelector('.scribe-approval-diff')!;
	assert.match(diff.textContent ?? '', /revision/);
	assert.doesNotMatch(diff.textContent ?? '', /proposal/);
	assert.ok(input.ownerDocument.activeElement === input);
	assert.deepEqual(decisions, []);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Cancel edits' })));
	assert.match(diff.textContent ?? '', /proposal/);
	edit();
	dispatchInDom(() => fireEvent.input(view.getByRole('textbox'), { target: { value: '' } }));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Save edited draft' })));
	assert.deepEqual(decisions, [{ allow: true, editedContent: '' }]);
});

void test('choosing a row immediately returns the matching decision', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const approval: ToolApproval = { kind: 'shell', commandScope, title: 'Bash', target: '/work/project', after: 'npm test' };
	const mount = () => {
		const decisions: ApprovalResult[] = [];
		const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{ ...approval, decide: (result) => decisions.push(result) }}
			executionMode="ask" /></div>);
		return { decisions, view };
	};
	const allow = mount();
	dispatchInDom(() => fireEvent.click(allow.view.getByText(text.chatApprovalAllow)));
	assert.deepEqual(allow.decisions, [{ allow: true }]);
	allow.view.unmount();

	const always = mount();
	dispatchInDom(() => fireEvent.click(always.view.getByText(text.chatApprovalAlways)));
	assert.deepEqual(always.decisions, [{ allow: true, remember: true }]);
	always.view.unmount();

	const deny = mount();
	dispatchInDom(() => fireEvent.click(deny.view.getByText(text.chatDeny)));
	assert.deepEqual(deny.decisions, [{ allow: false }]);
	deny.view.unmount();

	const switched = mount();
	dispatchInDom(() => fireEvent.click(switched.view.getByText(text.chatApprovalAllowSwitch)));
	assert.deepEqual(switched.decisions, [{ allow: true, switchMode: 'auto-review' }]);
	switched.view.unmount();

	const confirm = mount();
	dispatchInDom(() => fireEvent.click(confirm.view.getByRole('button', { name: text.chatApprovalConfirm })));
	assert.deepEqual(confirm.decisions, [{ allow: true }]);
});

void test('keyboard selection moves through the list and the final choice goes to the model', async t => {
	const mock = hostMock();
	t.after(() => mock.deregister());
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { uiText } = await import('../uiText');
	const text = uiText();
	const decisions: ApprovalResult[] = [];
	const view = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'shell', commandScope, title: 'Bash', target: '/work/project', after: 'npm test',
		decide: (result) => decisions.push(result),
	}} executionMode="ask" /></div>);
	const list = view.container.querySelector<HTMLElement>('[role="radiogroup"]');
	assert.ok(list);
	dispatchInDom(() => {
		fireEvent.keyDown(list, { key: 'ArrowDown' });
		fireEvent.keyDown(list, { key: 'Enter' });
	});
	assert.deepEqual(decisions, [{ allow: true, remember: true }]);

	view.unmount();
	const telling: ApprovalResult[] = [];
	const tell = renderInDom(t, <div className="scribe-ui"><ApprovalView approval={{
		kind: 'shell', commandScope, title: 'Bash', target: '/work/project', after: 'npm test',
		decide: (result) => telling.push(result),
	}} executionMode="ask" /></div>);
	dispatchInDom(() => fireEvent.click(tell.getByText(text.chatApprovalTellModel)));
	const box = tell.getByPlaceholderText(text.chatApprovalTellPlaceholder);
	dispatchInDom(() => fireEvent.input(box, { target: { value: 'Use npm run lint instead' } }));
	dispatchInDom(() => fireEvent.keyDown(box, { key: 'Enter' }));
	assert.deepEqual(telling, [{ allow: false, instruction: 'Use npm run lint instead' }]);
});
