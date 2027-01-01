import { renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import type { App } from 'obsidian';
import type { ChatGoal } from '../../orchestration/chatGoal';
import { createChatGoalScheduler } from '../../orchestration/chatGoalScheduler';
import type { ConversationStore, Message, RunState } from '../../types';
import { mockModalHost } from './modalHost';

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((res) => { resolve = res; });
	return { promise, resolve };
}

function readNote(path: string, lines: string[]): Message {
	return {
		role: 'tool',
		toolName: 'Read',
		toolCallId: `read:${path}`,
		isError: false,
		content: [`${path}（第 1–${lines.length} 行）`, ...lines.map((line, i) => `${i + 1}\t${line}`)].join('\n'),
	};
}

function reportedRun(taskId: string, messages: Message[], checks: { criterion: number; evidence: string; notePaths?: string[] }[], remaining: string[], goalReview?: RunState['goalReview']): RunState {
	return {
		taskId,
		turn: 1,
		status: 'done',
		pendingCalls: [],
		...(goalReview && { goalReview }),
		messages: [...messages, { role: 'assistant', content: `<!-- scribe-goal-report: ${JSON.stringify({ checks, remaining })} -->` }],
	};
}

async function waitUntil(predicate: () => boolean, label: string, maxTurns = 80) {
	for (let i = 0; i < maxTurns; i++) {
		if (predicate()) return;
		await setImmediate();
	}
	assert.fail(`Timed out waiting for: ${label}`);
}

void test('双界面共享同一会话目标调度：每轮仅启动一次，关掉其中一处不中断，关掉最后一片才暂停', async (t) => {
	mockModalHost(t);
	const { useChatGoal } = await import('../useChatGoal');
	const { default: ChatGoalStatus } = await import('../components/ChatGoalStatus');
	const { container: modalHost } = renderInDom(t, null);
	const app = { modalHost } as unknown as App;
	const saved = new Map<string, ChatGoal | null>();
	const store: Pick<ConversationStore, 'loadGoal' | 'saveGoal'> = {
		loadGoal: async (id) => saved.get(id),
		saveGoal: async (id, value) => { saved.set(id, value); },
	};
	const goals = createChatGoalScheduler({ store });
	const starts: Array<{ pane: string; goal: ChatGoal; done: ReturnType<typeof deferred<RunState | undefined>> }> = [];
	const stops: string[] = [];
	let createInFirst!: (objective: string) => Promise<boolean>;
	let hideSecond!: () => void;
	let closeFirst!: () => void;

	function Pane({ name, isOpen }: { name: string; isOpen: boolean }) {
		const goal = useChatGoal({
			app,
			goals,
			conversationId: 'shared-chat',
			isOpen,
			canContinue: isOpen,
			start: (value) => {
				const done = deferred<RunState | undefined>();
				starts.push({ pane: name, goal: value, done });
				return done.promise;
			},
			stopRunning: () => { stops.push(name); },
			onDefinitionChange: () => {},
		});
		if (name === 'pane-1') createInFirst = (objective) => goal.create(objective);
		return <div data-testid={name}><ChatGoalStatus goal={goal} /></div>;
	}

	function DualHost() {
		const [showSecond, setShowSecond] = useState(true);
		const [firstOpen, setFirstOpen] = useState(true);
		hideSecond = () => setShowSecond(false);
		closeFirst = () => setFirstOpen(false);
		return <>
			<Pane name="pane-1" isOpen={firstOpen} />
			{showSecond && <Pane name="pane-2" isOpen={true} />}
		</>;
	}

	const view = renderInDom(t, <DualHost />);
	await waitUntil(() => goals.snapshot('shared-chat').ready, 'dual host ready');
	assert.equal(await createInFirst('核对 [[笔记.md]] 的摘要'), true);
	await waitUntil(() => starts.length === 1, 'round 1 started');
	assert.equal(view.getAllByRole('button', { name: /In progress 核对/u }).length, 2, '两处界面同步显示进行中');
	assert.equal(starts.length, 1, '重复挂载只启动一轮');

	// 卸载第二处界面，第一处仍打开：不暂停、不中断。
	flushSync(hideSecond);
	await setImmediate();
	assert.deepEqual(stops, []);
	assert.equal(goals.snapshot('shared-chat').goal?.status, 'active');

	// 第一轮推进后仅再启动一轮。
	starts[0]!.done.resolve(reportedRun('r1', [readNote('笔记.md', ['# 摘要', '第一段'])], [], ['补全第二段']));
	await waitUntil(() => starts.length === 2, 'round 2 started');

	// 关闭最后一处界面：立即停止并保存 closed 暂停状态，迟到结果不覆盖。
	flushSync(closeFirst);
	await waitUntil(() => saved.get('shared-chat')?.status === 'paused', 'paused on last close');
	assert.equal(stops.length, 1);
	assert.equal(saved.get('shared-chat')?.reason, 'closed');
	starts[1]!.done.resolve(reportedRun('r2', [readNote('笔记.md', ['# 摘要', '完整'])],
		[{ criterion: 1, evidence: '完成', notePaths: ['笔记.md'] }], [], 'passed'));
	await setImmediate();
	assert.equal(saved.get('shared-chat')?.status, 'paused');
	assert.equal(saved.get('shared-chat')?.reason, 'closed');
});

void test('界面快速切换对话与保存失败诊断：迟到结果不覆盖，失败后展示暂停与继续按钮并可恢复', async (t) => {
	mockModalHost(t);
	const { useChatGoal } = await import('../useChatGoal');
	const { default: ChatGoalStatus } = await import('../components/ChatGoalStatus');
	const { container: modalHost } = renderInDom(t, null);
	const app = { modalHost } as unknown as App;
	const saved = new Map<string, ChatGoal | null>();
	let rejectSave = false;
	const store: Pick<ConversationStore, 'loadGoal' | 'saveGoal'> = {
		loadGoal: async (id) => saved.get(id),
		saveGoal: async (id, value) => {
			if (rejectSave) throw new Error('storage offline');
			saved.set(id, value);
		},
	};
	const goals = createChatGoalScheduler({ store });
	const starts: Array<{ id: string; done: ReturnType<typeof deferred<RunState | undefined>> }> = [];
	let setConversation!: (id: string) => void;
	let currentGoal!: ReturnType<typeof useChatGoal>;

	function SwitchablePane() {
		const [conversationId, updateId] = useState('chat-a');
		setConversation = updateId;
		currentGoal = useChatGoal({
			app,
			goals,
			conversationId,
			isOpen: true,
			canContinue: true,
			start: () => {
				const done = deferred<RunState | undefined>();
				starts.push({ id: conversationId, done });
				return done.promise;
			},
			stopRunning: () => {},
			onDefinitionChange: () => {},
		});
		return <ChatGoalStatus goal={currentGoal} />;
	}

	const view = renderInDom(t, <SwitchablePane />);
	await waitUntil(() => currentGoal.ready, 'chat-a ready');
	assert.equal(await currentGoal.create('核对 [[资料.md]]'), true);
	await waitUntil(() => starts.length === 1, 'chat-a round 1 started');

	// 快速切换 chat-a -> chat-b -> chat-a。
	flushSync(() => setConversation('chat-b'));
	flushSync(() => setConversation('chat-a'));
	await waitUntil(() => saved.get('chat-a')?.status === 'paused', 'chat-a paused on switch');
	starts[0]!.done.resolve(reportedRun('late-a', [readNote('资料.md', ['# 资料'])],
		[{ criterion: 1, evidence: '完成', notePaths: ['资料.md'] }], [], 'passed'));
	await setImmediate();
	assert.equal(currentGoal.value?.status, 'paused');
	assert.equal(currentGoal.value?.reason, 'closed');
	assert.equal(starts.length, 1, '快速切回后不自动重启');

	// 点击继续开始新一轮，然后模拟该轮结果保存失败：界面转为暂停并显示保存失败提示与继续按钮。
	(await view.findByRole('button', { name: 'Resume' })).click();
	await waitUntil(() => starts.length === 2, 'resumed round started');
	rejectSave = true;
	starts[1]!.done.resolve(reportedRun('fail-save', [readNote('资料.md', ['# 资料'])],
		[{ criterion: 1, evidence: '完成', notePaths: ['资料.md'] }], [], 'passed'));
	await waitUntil(() => currentGoal.failure?.kind === 'save', 'save failure shown');
	assert.deepEqual(currentGoal.failure, { kind: 'save', action: 'round' });
	assert.match((await view.findByRole('alert')).textContent ?? '', /The goal could not be saved/u);
	const resumeButton = await view.findByRole('button', { name: 'Resume' });
	assert.equal(currentGoal.value?.status, 'paused');
	assert.equal(starts.length, 2, '保存失败后停止自动续跑');

	// 存储恢复后点击继续可清除提示并完成目标。
	rejectSave = false;
	resumeButton.click();
	await waitUntil(() => starts.length === 3, 'recovered round started');
	assert.equal(view.queryByRole('alert'), null);
	starts[2]!.done.resolve(reportedRun('ok-save', [readNote('资料.md', ['# 资料'])],
		[{ criterion: 1, evidence: '完成', notePaths: ['资料.md'] }], [], 'passed'));
	await waitUntil(() => currentGoal.value?.status === 'complete', 'goal completed');
});
