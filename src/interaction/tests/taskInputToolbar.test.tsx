import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createRef, useState, type ComponentProps } from 'react';
import { flushSync } from 'react-dom';
import { waitFor } from '@testing-library/react/pure';
import type TaskInput from '../components/TaskInput';

type Props = ComponentProps<typeof TaskInput>;

void test('the composer toolbar sends and stops through the same native control with the original hints', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:toolbar-host' } : next(id, context),
		load: (url, context, next) => url === 'test:toolbar-host' ? {
			shortCircuit: true, format: 'commonjs', source: [
				"exports.getLanguage = () => 'en'; exports.Platform = { isMacOS: true };",
				'exports.Modal = class {}; exports.Scope = class {}; exports.Component = class {};',
				'exports.setIcon = (element, icon) => { element.dataset.testIcon = icon; };',
				'exports.setTooltip = (element, text) => { element.dataset.testTooltip = text; element.setAttribute("aria-label", text); };',
				'Object.assign(global, { Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node, MutationObserver: window.MutationObserver });',
				'window.HTMLElement.prototype.onWindowMigrated = () => () => {};',
				'window.HTMLElement.prototype.createDiv = function({ cls = "" } = {}) {',
				'	const child = this.appendChild(this.ownerDocument.createElement("div"));',
				'	child.className = cls; return child;',
				'};',
			].join('\n'),
		} : next(url, context),
	});
	t.after(() => mock.deregister());

	const { default: Composer } = await import('../components/TaskInput');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const input = createRef<HTMLTextAreaElement>();
	const submit = t.mock.fn<Props['onSubmit']>();
	const events: [string, boolean][] = [];
	const record = (action: string) => { events.push([action, doc.activeElement === input.current]); };
	const ignore = () => {};
	const props: Props = {
		inputRef: input, busy: false, disabled: false, conversationId: 'fixture', instruction: 'Fixture instruction',
		placeholder: 'Fixture draft', skillMentions: [], thinking: { levels: [] }, error: '',
		skills: { scope: () => ['fixture-scope'] } as Props['skills'],
		context: {
			app: {} as Props['context']['app'], conversationStore: { list: async () => [], load: async id => ({ id, runs: [] }) },
			refs: [], onAdd: ignore, onAddQuote: ignore, onRemove: ignore, onRemoveQuotes: ignore,
		},
		modelGroups: [{ id: 'provider', label: 'Fixture provider', models: [{ id: 'model', value: 'model' }] }],
		modelValue: 'model', onChange: ignore, onModelChange: async () => false, onThinkingChange: ignore,
		onSubmit: submit, onStop: () => record('stop'), queueDuringRun: true,
		slashCommands: { surface: 'main', run: () => false },
		composerMode: { kind: 'plan', onClose: () => record('close plan') },
		onResume: () => record('resume'), onContinueQueue: () => record('continue'),
	};

	let changeProps: (props: Partial<Props>) => void = () => assert.fail('The composer has not mounted');
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [overrides, setOverrides] = useState<Partial<Props>>({});
		changeProps = next => setOverrides(current => ({ ...current, ...next }));
		return <div ref={setHost} className="scribe-app scribe-ui"><PortalProvider root={host}>
			<Composer {...props} {...overrides} />
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const button = (name: string) => view.getByRole<HTMLButtonElement>('button', { name });
	const click = (element: HTMLButtonElement) => flushSync(() => element.click());
	const update = (next: Partial<Props>) => flushSync(() => changeProps(next));
	const draft = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Fixture draft' });
	const add = button('Add context');
	const slash = button('Slash commands');
	const closePlan = button('Exit plan mode');
	const resume = button('Review before resuming');
	const continueQueue = button('Continue queue');
	const send = button('Submit');
	const disclosure = 'Submitting sends your instructions to Fixture provider. It may also send chat history and material read by tools.';
	const queueHint = 'Press Enter in the message field to add a message to the queue.';

	assert.ok([add, slash, closePlan, resume, continueQueue].every(action => action.type === 'button'));
	assert.equal(send.type, 'submit');
	assert(draft.form && draft.form === send.form && draft.matches('textarea.scribe-input.scribe-ui-textarea'));
	// 模型标签和发送按钮同处一个不换行的动作组，模型名变长时只截断标签。
	const actions = view.container.querySelector('.scribe-compose-submit > .scribe-compose-actions');
	assert.ok(actions);
	const modelTrigger = view.container.querySelector('.scribe-compose-model');
	assert.ok(modelTrigger && actions.contains(modelTrigger) && actions.contains(send));
	update({ modelSaving: true });
	assert.ok(resume.disabled && continueQueue.disabled && send.disabled);
	[resume, continueQueue, send].forEach(click);
	assert.deepEqual(events, []);
	assert.equal(submit.mock.callCount(), 0);
	update({ modelSaving: false });

	draft.focus();
	draft.setSelectionRange(1, 5);
	for (const action of [add, slash]) {
		dispatchInDom(() => assert.equal(fireEvent.mouseDown(action), false));
		assert(doc.activeElement === draft);
		assert.deepEqual([draft.selectionStart, draft.selectionEnd], [1, 5]);
	}
	for (const action of [closePlan, resume, continueQueue]) {
		action.focus();
		click(action);
		assert(doc.activeElement === draft);
	}
	assert.deepEqual(events, [['close plan', false], ['resume', true], ['continue', true]]);
	assert.equal(submit.mock.callCount(), 0);

	const enter = (keys: KeyboardEventInit & { keyCode?: number } = {}) => dispatchInDom(() => fireEvent.keyDown(draft, { key: 'Enter', ...keys }));
	for (const keys of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }]) enter(keys);
	assert.equal(submit.mock.callCount(), 0);
	dispatchInDom(() => assert(fireEvent.paste(draft, { clipboardData: { files: [], items: [] } })));
	update({ disabled: true });
	const clipboardData = { files: [new testWindow.File(['fixture'], 'local.png', { type: 'image/png' })], items: [] };
	dispatchInDom(() => assert.equal(fireEvent.paste(draft, { clipboardData }), false));
	update({ disabled: false });
	click(send);
	await waitFor(() => assert.deepEqual(submit.mock.calls.map(call => call.arguments), [['Fixture instruction', [], ['fixture-scope']]]));
	await waitFor(() => assert(!send.disabled));
	assert.equal(send.dataset.testTooltip, 'Submit (Enter)\n' + disclosure);
	assert.equal(send.getAttribute('aria-description'), disclosure);
	assert.equal(add.dataset.testTooltip, 'Add context');
	assert.equal(resume.dataset.testTooltip, 'Review before resuming');
	assert.ok([send, add, resume].every(action => !action.hasAttribute('title')));

	update({ busy: true, onResume: undefined });
	const stop = button('Stop task');
	assert(stop === send);
	assert.equal(stop.type, 'button');
	assert.equal(stop.getAttribute('aria-keyshortcuts'), 'Escape');
	assert.equal(stop.getAttribute('aria-description'), queueHint);
	assert.equal(stop.dataset.testTooltip, 'Stop task (Esc)\n' + queueHint);
	assert.equal(stop.firstElementChild?.getAttribute('data-test-icon'), 'square');
	assert.ok(continueQueue.disabled);
	stop.focus();
	click(stop);
	assert.deepEqual(events.at(-1), ['stop', true]);
	assert.equal(submit.mock.callCount(), 1);

	update({ busy: false, queueDuringRun: false, onContinueQueue: undefined, composerMode: undefined,
		onClose: () => record('close side chat'), slashCommands: { surface: 'side', run: () => false } });
	assert(!view.queryByRole('button', { name: 'Slash commands' }));
	const closeSide = button('Close side chat');
	assert.equal(closeSide.type, 'button');
	assert.equal(closeSide.dataset.testTooltip, 'Close side chat');
	click(closeSide);
	assert.deepEqual(events.at(-1), ['close side chat', true]);
	assert.equal(submit.mock.callCount(), 1);
	assert(button('Submit') === send);
	assert.equal(send.dataset.testTooltip, 'Submit (Enter)\n' + disclosure);
	draft.focus();
	enter();
	enter({ repeat: true });
	await waitFor(() => assert.equal(submit.mock.callCount(), 2));
	assert.deepEqual(submit.mock.calls[1]?.arguments, ['Fixture instruction', [], ['fixture-scope']]);
});
