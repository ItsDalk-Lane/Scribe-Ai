import { Modal, Setting } from 'obsidian';
import { formatUiText, selectUiText } from './uiLanguage';
import type { App } from 'obsidian';
import { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react';
import { createHostDialogLayout } from '../ui/host/nativeControls';
import type { RunState } from '../types';
import { MAX_GOAL_CRITERIA, MAX_GOAL_LENGTH, parseChatGoal, validGoalCriteria } from '../orchestration/chatGoal';
import type { ChatGoal, GoalPause } from '../orchestration/chatGoal';
import type { ChatGoalObserverHandle, ChatGoalScheduler, GoalFailure } from '../orchestration/chatGoalScheduler';
import { confirmAction } from './ConfirmModal';
import type { SlashUi } from './slashUi';
import { uiText } from './uiText';

export function goalText() {
	const copy = selectUiText([{
		title: 'Chat goal', objective: 'Objective', criteria: 'Acceptance criteria (one per line)', create: 'Start goal',
		edit: 'Edit', resume: 'Resume', pause: 'Pause', clear: 'Clear', cancel: 'Cancel', save: 'Save',
		replace: 'Starting a new goal replaces the current goal. Chat history will be kept.', confirmClear: 'Clear this goal? Chat history will be kept.',
		invalidObjective: 'Enter an objective of up to {maxLength} characters.', invalidContext: 'Select the goal’s attachments or skills again.',
		invalid: 'Enter a goal, up to {maxCriteria} acceptance criteria.',
		missing: 'Enter /goal followed by your objective first.', saveFailed: 'The goal could not be saved. Automatic work has stopped.',
		loadFailed: 'The goal could not be loaded. Reopen the chat.', checked: 'Checked', remaining: 'Remaining', working: 'Working on this round', changed: 'The goal changed. Open the editor again.', waiting: 'Waiting for this chat to become idle',
		active: 'In progress', paused: 'Paused', complete: 'Complete', current: 'This start', total: 'Total rounds',
		proof: 'Completion evidence', reasons: {
			manual: 'Paused manually.', plan: 'Switched to Plan mode.', closed: 'The chat was closed or reopened. Resume to continue.', stalled: 'The last round made no confirmed progress. See chat history.', failed: 'The last round ended early. See chat history.',
			blocked: 'The last round needs your attention. Resume when ready.', verification: 'The independent review could not verify every criterion. Check the remaining items before resuming.',
		},
	}, {
		title: '聊天目标', objective: '目标内容', criteria: '验收条件（每行一项）', create: '启动目标',
		edit: '编辑', resume: '继续', pause: '暂停', clear: '清除', cancel: '取消', save: '保存',
		replace: '启动新目标会替换当前目标，聊天记录会保留。', confirmClear: '清除这个目标？聊天记录会保留。',
		invalidObjective: '请输入不超过 {maxLength} 个字符的目标。', invalidContext: '目标包含无效的资料或技能，请重新选择。',
		invalid: '请输入目标，填写最多 {maxCriteria} 项验收条件。',
		missing: '请先输入 /goal 和目标内容。', saveFailed: '目标进度保存失败，自动续做已停止。',
		loadFailed: '无法读取目标记录，请重新打开聊天。', checked: '已核对', remaining: '待处理', working: '正在执行本轮', changed: '目标已更改，请重新打开。', waiting: '等待本聊天空闲后继续',
		active: '进行中', paused: '已暂停', complete: '已完成', current: '本次', total: '累计轮数',
		proof: '完成依据', reasons: {
			manual: '已手动暂停。', plan: '已切换到计划模式。', closed: '聊天已关闭或重开，请手动继续。', stalled: '上一轮未取得可确认的新进展。请查看聊天记录。', failed: '上一轮未成功结束，请查看聊天记录。',
			blocked: '需要你处理上一轮的问题。处理后可手动继续。', verification: '独立复核未确认全部验收条件。请核对待处理项后继续。',
		},
	}, {
		title: '聊天目標', objective: '目標內容', criteria: '驗收條件（每行一項）', create: '啟動目標',
		edit: '編輯', resume: '繼續', pause: '暫停', clear: '清除', cancel: '取消', save: '儲存',
		replace: '啟動新目標會替換目前的目標，聊天紀錄會保留。', confirmClear: '清除這個目標？聊天紀錄會保留。',
		invalidObjective: '請輸入不超過 {maxLength} 個字元的目標。', invalidContext: '目標包含無效的資料或技能，請重新選擇。',
		invalid: '請輸入目標，填寫最多 {maxCriteria} 項驗收條件。',
		missing: '請先輸入 /goal 和目標內容。', saveFailed: '目標進度儲存失敗，自動續做已停止。',
		loadFailed: '無法讀取目標紀錄，請重新開啟聊天。', checked: '已核對', remaining: '待處理', working: '正在執行本輪', changed: '目標已變更，請重新開啟。', waiting: '等待此聊天閒置後繼續',
		active: '進行中', paused: '已暫停', complete: '已完成', current: '本次', total: '累計輪數',
		proof: '完成依據', reasons: {
			manual: '已手動暫停。', plan: '已切換到計畫模式。', closed: '聊天已關閉或重開，請手動繼續。', stalled: '上一輪未取得可確認的新進展。請查看聊天紀錄。', failed: '上一輪未成功結束，請查看聊天紀錄。',
			blocked: '需要你處理上一輪的問題。處理後可手動繼續。', verification: '獨立複核未確認全部驗收條件。請核對待處理項目後繼續。',
		},
	}]);
	return { ...copy,
		invalidObjective: formatUiText(copy.invalidObjective, { maxLength: MAX_GOAL_LENGTH }),
		invalid: formatUiText(copy.invalid, { maxCriteria: MAX_GOAL_CRITERIA }),
	};
}

type GoalContext = Pick<ChatGoal, 'workspace' | 'refs' | 'imageSourcePath' | 'chatQuotes' | 'skillMentions' | 'skillScope' | 'skillNotePaths'>;
type GoalDraft = Required<Pick<ChatGoal, 'objective' | 'criteria'>>;

function editGoal(app: App, draft: ChatGoal, ui?: SlashUi) {
	const text = goalText();
	function render(host: HTMLElement, done: (value?: GoalDraft) => void, actions = host) {
		let objective: HTMLTextAreaElement | undefined;
		let criteria: HTMLTextAreaElement | undefined;
		new Setting(host).setName(text.objective).addTextArea((field) => {
			objective = field.setValue(draft.objective).inputEl;
			objective.rows = 4;
			objective.maxLength = MAX_GOAL_LENGTH;
			objective.setAttribute('aria-label', text.objective);
		});
		new Setting(host).setName(text.criteria).setDesc(uiText().chatGoalReviewDisclosure).addTextArea((field) => {
			criteria = field.setValue(draft.criteria?.join('\n') ?? '').inputEl;
			criteria.rows = 3;
			criteria.setAttribute('aria-label', text.criteria);
		});
		const error = host.createDiv({ cls: 'scribe-chat-error', attr: { role: 'alert' } });
		new Setting(actions).addButton((button) => button.setButtonText(text.cancel).onClick(() => done()))
			.addButton((button) => button.setButtonText(text.save).setCta().onClick(() => {
				const value = objective?.value.trim();
				const checks = [...new Set(criteria?.value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean))];
				const conditions = checks.length ? checks : [value];
				if (!value || value.length > MAX_GOAL_LENGTH || !validGoalCriteria(conditions)) {
					error.setText(text.invalid);
					return;
				}
				done({ objective: value, criteria: conditions });
			}));
		queueMicrotask(() => objective?.focus());
	}
	if (ui) return ui.custom<GoalDraft>(text.title, render);
	return new Promise<GoalDraft | undefined>((resolve) => {
		const modal = new Modal(app);
		modal.modalEl.addClass('scribe-goal-modal');
		let result: GoalDraft | undefined;
		modal.setTitle(text.title);
		modal.onOpen = () => {
			const { body, actions } = createHostDialogLayout(modal.contentEl);
			render(body, (value) => { result = value; modal.close(); }, actions);
		};
		modal.onClose = () => resolve(result);
		modal.open();
	});
}

function confirmGoal(app: App, message: string, confirmText: string, ui?: SlashUi): Promise<boolean> {
	const text = goalText();
	if (ui) return ui.confirm(text.title, message, confirmText);
	return new Promise((resolve) => {
		let accepted = false;
		confirmAction(app, { title: text.title, message, confirmText, cancelText: text.cancel,
			onConfirm: () => { accepted = true; }, onClose: () => resolve(accepted) });
	});
}

interface GoalOptions {
	app: App;
	goals: ChatGoalScheduler;
	conversationId: string;
	isOpen: boolean;
	canContinue: boolean;
	start: (goal: ChatGoal, controls: { setWorkActive: (active: boolean) => void }) => Promise<RunState | undefined>;
	stopRunning: (goal: ChatGoal) => void;
	onDefinitionChange: () => void;
}

export function useChatGoal({ app, goals, conversationId, isOpen, canContinue, start, stopRunning, onDefinitionChange }: GoalOptions) {
	const subscribe = useCallback((listener: () => void) => goals.subscribe(conversationId, listener), [goals, conversationId]);
	const getSnapshot = useCallback(() => goals.snapshot(conversationId), [goals, conversationId]);
	const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	const [opened, setOpened] = useState(false);
	const [uiError, setUiError] = useState<{ conversationId: string; goals: ChatGoalScheduler; message: string }>();
	const [dismissed, setDismissed] = useState<{ conversationId: string; goals: ChatGoalScheduler; failure: GoalFailure }>();
	const mounted = useRef(false);
	const open = useRef(isOpen);
	const continuable = useRef(canContinue);
	const changing = useRef(false);
	const scheduler = useRef(goals);
	const currentId = useRef(conversationId);
	const handleRef = useRef<ChatGoalObserverHandle>(undefined);

	open.current = isOpen;
	continuable.current = canContinue;
	scheduler.current = goals;
	currentId.current = conversationId;

	const startRound = useEffectEvent((value: ChatGoal, controls: { setWorkActive: (active: boolean) => void }) => start(value, controls));
	const stopRound = useEffectEvent((value: ChatGoal) => stopRunning(value));
	const refreshIndex = useEffectEvent(onDefinitionChange);

	useEffect(() => {
		mounted.current = true;
		const handle = goals.attach(conversationId, {
			open: open.current,
			canContinue: continuable.current,
			start: (value, controls) => startRound(value, controls),
			stop: value => stopRound(value),
			onDefinitionChange: () => refreshIndex(),
		});
		handleRef.current = handle;
		return () => {
			mounted.current = false;
			if (handleRef.current === handle) handleRef.current = undefined;
			handle.detach();
		};
	}, [conversationId, goals]);

	useEffect(() => {
		handleRef.current?.update({ open: isOpen, canContinue });
	}, [isOpen, canContinue]);

	const activeUiError = uiError?.conversationId === conversationId && uiError.goals === goals ? uiError.message : '';
	const activeFailure = snapshot.failure && !(dismissed?.conversationId === conversationId
		&& dismissed.goals === goals && dismissed.failure === snapshot.failure) ? snapshot.failure : undefined;
	const error = activeUiError || (activeFailure ? (activeFailure.kind === 'load' ? goalText().loadFailed : goalText().saveFailed) : '');

	function setError(message: string) {
		setUiError(message ? { conversationId, goals, message } : undefined);
		setDismissed(!message && snapshot.failure ? { conversationId, goals, failure: snapshot.failure } : undefined);
	}

	function pause(reason: GoalPause): Promise<boolean> {
		setUiError(undefined);
		return scheduler.current.pause(currentId.current, reason);
	}

	async function create(description: string, context?: GoalContext, ui?: SlashUi): Promise<boolean> {
		const activeScheduler = scheduler.current;
		const activeId = currentId.current;
		const latest = activeScheduler.snapshot(activeId);
		if (!latest.ready || !mounted.current || !open.current || changing.current) return false;
		const text = goalText();
		const objective = description.trim();
		if (!objective || objective.length > MAX_GOAL_LENGTH) throw new Error(text.invalidObjective);
		const next = parseChatGoal({ ...context, objective, criteria: [objective], status: 'active',
			usedRounds: 0, totalRounds: 0, workedMs: 0 });
		if (!next) throw new Error(text.invalidContext);
		const existing = latest.goal;
		changing.current = true;
		try {
			if (existing && !await confirmGoal(app, text.replace, text.create, ui)) return false;
			if (!mounted.current || !open.current || scheduler.current !== activeScheduler || currentId.current !== activeId) return false;
			setUiError(undefined);
			const saved = await activeScheduler.create(activeId, next, latest.definition);
			if (!saved) return false;
			if (mounted.current) setOpened(false);
			return true;
		} finally {
			changing.current = false;
		}
	}

	async function edit(existing: ChatGoal, definition: symbol, ui?: SlashUi): Promise<boolean> {
		const owner = handleRef.current;
		changing.current = true;
		try {
			const next = await editGoal(app, existing, ui);
			if (!next || !mounted.current || !open.current) return false;
			if (handleRef.current !== owner) throw new Error(goalText().changed);
			setUiError(undefined);
			const outcome = await goals.edit(conversationId, next, definition);
			if (outcome === 'stale') throw new Error(goalText().changed);
			return outcome === 'saved';
		} finally {
			changing.current = false;
		}
	}

	async function command(argument: string, ui?: SlashUi): Promise<boolean> {
		const activeScheduler = scheduler.current;
		const activeId = currentId.current;
		const latest = activeScheduler.snapshot(activeId);
		if (!latest.ready || !mounted.current || !open.current || changing.current) return false;
		const text = goalText();
		const value = latest.goal;
		const objective = argument.trim();
		const action = objective.toLowerCase();
		if (!action && value) {
			setOpened(true);
			return true;
		}
		if (action === 'pause' || action === 'resume' || action === 'edit' || action === 'clear') {
			if (!value || !latest.definition) throw new Error(text.missing);
			if (action === 'pause') return pause('manual');
			if (action === 'resume') {
				setUiError(undefined);
				return activeScheduler.resume(activeId);
			}
			if (action === 'edit') return edit(value, latest.definition, ui);
			changing.current = true;
			try {
				const confirmed = await confirmGoal(app, text.confirmClear, text.clear, ui);
				if (!confirmed || !mounted.current || !open.current || scheduler.current !== activeScheduler || currentId.current !== activeId) return false;
				setUiError(undefined);
				return activeScheduler.clear(activeId, latest.definition);
			} finally {
				changing.current = false;
			}
		}
		return create(objective, undefined, ui);
	}

	return {
		value: snapshot.goal, ready: snapshot.ready, opened, setOpened, working: snapshot.working,
		error, command, setError, pause, create,
		elapsedMs: snapshot.workClock.workedMs, workStartedAt: snapshot.workClock.startedAt,
		failure: snapshot.failure,
	};
}
