import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import type ScribeAiPlugin from '../../main';
import type { LibrarySkill, ManagedSkillLibrary } from '../../skills/library/contracts';
import { mockModalHost } from './modalHost';

const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));

void test('opening a skill from settings shows a read-only floating dialog with structured frontmatter and rendered body', async (t) => {
	mockModalHost(t);
	const host = createRequire(__filename)('obsidian') as typeof import('obsidian');
	const load = t.mock.fn();
	const unload = t.mock.fn();
	Object.assign(host.Component.prototype, { load, unload });
	const render = t.mock.fn<typeof host.MarkdownRenderer.render>(async (_app, markdown, element) => {
		element.textContent = markdown;
	});
	Object.assign(host, { MarkdownRenderer: { render } });
	const { renderSkillSettings } = await import('../skills/skillUi');

	const local: LibrarySkill = {
		name: 'example',
		description: 'Fixture skill',
		path: 'fixture/example',
		source: { kind: 'local', displayPath: '/fixture/origin' },
		enabled: true,
		allowImplicit: false,
		userInvocable: true,
		usage: { count: 0 },
		dependencies: [{ type: 'command', name: 'fixture-tool' }],
	};
	const builtin: LibrarySkill = {
		...local,
		name: 'builtin-fixture',
		path: 'fixture/builtin',
		source: { kind: 'builtin' },
		dependencies: [],
	};
	const installed = [local, builtin];
	const raw = [
		'---',
		'name: example',
		'description: Fixture skill',
		'tags:',
		'  - chart',
		'  - ui',
		'metadata:',
		'  author: scribe',
		'---',
		'# 原始正文',
		'',
		'正文说明段落。',
	].join('\n');
	const readFile = t.mock.fn<ManagedSkillLibrary['readFile']>(async () => raw);
	const checkDependencies = t.mock.fn<ManagedSkillLibrary['checkDependencies']>(async () => [
		{ name: 'fixture-tool', ready: true, detail: 'Fixture ready' },
	]);
	checkDependencies.mock.mockImplementationOnce(async () => [{ name: 'fixture-tool', ready: false, detail: 'Fixture missing' }]);
	const openSkillChat = t.mock.fn<ScribeAiPlugin['openSkillChat']>(async () => {});
	const registry = {
		library: { list: async () => installed, builtinStatus: async () => [], readFile, checkDependencies },
		options: () => ({ sharedDirectories: [], catalogBudgetPercent: 2, catalogBudgetMaxTokens: 10000 }),
		budgetStatus: () => ({ shortened: false, omitted: [] }),
		subscribe: () => () => {},
		notify() {},
	};
	const document = testWindow.document as unknown as Document;
	const shell = document.body.createDiv();
	const pageHost = shell.createDiv();
	const modalHost = shell.createDiv();
	const plugin = {
		app: { modalHost, keymap: {} },
		services: { settings: {}, orchestration: { skills: registry } },
		openSkillChat,
	} as unknown as ScribeAiPlugin;
	const page = renderSkillSettings(plugin, pageHost, () => {});
	t.after(async () => {
		page.dispose();
		await Promise.resolve();
		shell.remove();
	});
	const pageView = within(pageHost);
	const dialogs = within(modalHost);

	async function open(name: string) {
		const label = await pageView.findByText(name, { selector: 'strong' });
		const opening = label.closest<HTMLButtonElement>('button');
		assert.ok(opening);
		click(opening);
		const heading = await dialogs.findByText(name, { selector: '.modal-title' });
		const modal = heading.closest<HTMLElement>('[role="dialog"]');
		assert.ok(modal);
		assert.ok(modal.classList.contains('scribe-skill-detail-modal'));
		return { modal, view: within(modal) };
	}

	const { modal, view } = await open(local.name);
	await view.findByText(/# 原始正文/u);
	assert.equal(render.mock.calls[0]?.arguments[1], '# 原始正文\n\n正文说明段落。');
	assert.match(render.mock.calls[0]?.arguments[3] ?? '', /\/example\/SKILL\.md$/u);
	assert.ok(load.mock.callCount() > 0);
	assert.ok(view.getByText('Local').classList.contains('scribe-ui-badge'));

	// 结构化前置属性区完整展示所有 YAML 字段。
	const frontmatter = view.getByRole('region', { name: 'Frontmatter' });
	assert.ok(within(frontmatter).getByText('name'));
	assert.ok(within(frontmatter).getByText('Fixture skill'));
	assert.ok(within(frontmatter).getByText('chart'));
	assert.ok(within(frontmatter).getByText('scribe'));

	// 详情浮窗移除只读标签、全局启用开关与全部编辑控件，保留操作按钮。
	assert.equal(view.queryByText('Read only'), null);
	assert.equal(view.queryByText('Global enabled'), null);
	assert.equal(view.queryByRole('switch'), null);
	assert.equal(view.queryByRole('radiogroup', { name: 'Skill view' }), null);
	assert.equal(view.queryByRole('tree'), null);
	assert.equal(view.queryByText('Skill settings'), null);
	assert.ok(view.getByRole('button', { name: 'Use now' }));
	assert.ok(view.getByRole('button', { name: 'Uninstall example' }));

	// 依赖检测保持可用。
	assert.ok(await view.findByText(/Fixture missing/u));
	const dependencies = view.getByRole('button', { name: 'Recheck dependencies' });
	click(dependencies);
	await view.findByText(/Fixture ready/u);
	assert.deepEqual(checkDependencies.mock.calls.map((call) => call.arguments), [['example'], ['example']]);

	// 点击“立即使用”后触发聊天并关闭悬浮弹窗。
	click(view.getByRole('button', { name: 'Use now' }));
	await waitFor(() => assert.equal(openSkillChat.mock.callCount(), 1));
	await waitFor(() => assert.equal(dialogs.queryByRole('dialog'), null));

	// 内置技能详情同样不显示只读标签和全局启用开关。
	const builtinModal = await open(builtin.name);
	await builtinModal.view.findByText(/# 原始正文/u);
	assert.ok(builtinModal.view.getByText('Built-in').classList.contains('scribe-ui-badge'));
	assert.equal(builtinModal.view.queryByText('Read only'), null);
	assert.equal(builtinModal.view.queryByRole('switch'), null);
	assert.ok(modal !== builtinModal.modal);
});
