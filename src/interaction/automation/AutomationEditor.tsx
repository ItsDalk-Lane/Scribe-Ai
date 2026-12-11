import { isVisibleVaultRelativePath } from '../../orchestration/vaultPaths';
import { isPublicVaultItem } from '../vaultSuggestions';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type SubmitEvent } from 'react';
import { Modal, Notice } from 'obsidian';
import { parse, stringify } from 'yaml';
import type ScribeAiPlugin from '../../main';
import { minute, occurrence, ruleIssues, sameSchedule, type AutomationRule } from '../../orchestration/automation/rules';
import type { AutomationTask } from '../../orchestration/automation/service';
import { obsidianCommands } from '../../orchestration/automation/hookActions';
import { hookOutputPath, hookScalars } from '../../orchestration/automation/hookRules';
import { chatModelKey } from '../../orchestration/settings/thinking';
import type { ConversationSummary, SkillInfo } from '../../types';
import { Button } from '../../ui/Button';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { confirmAction } from '../ConfirmModal';
import { tr } from '../locales/translate';
import { useChatModel } from '../useChatModel';
import { dateTime, idleMessage, idleQueue, taskSummary, timeUntil } from './presentation';
import { RuleForm, type ModelOption } from './RuleForm';

const requiredTitle = 'title-required' as const;

export interface AutomationEditorOptions {
	rule: AutomationRule;
	/** Existing task being edited; omitted when creating. */
	taskId?: string;
}

export interface AutomationEditorCallbacks {
	onSaved?: (task: AutomationTask, created: boolean) => void;
	onClose?: () => void;
}

function modelChoices(groups: ReturnType<typeof useChatModel>['groups'], rule?: AutomationRule): {
	models: ModelOption[]; value: string; available: boolean;
} {
	const value = rule?.model ? chatModelKey(rule.model.providerId, rule.model.model) : '';
	const models: ModelOption[] = [{ value: '', label: tr('automation-model-default') }, ...groups.flatMap(group =>
		group.models.map(item => ({ value: item.value, label: item.id, description: group.label, model: { providerId: group.id, model: item.id } })))];
	const available = models.some(item => item.value === value);
	if (rule?.model && !available) models.push({ value, label: rule.model.model, description: tr('automation-model-unavailable'), disabled: true });
	return { models, value, available };
}

function AutomationEditor({ plugin, initialRule, taskId, requestClose, onDirtyChange, onSaved }: {
	plugin: ScribeAiPlugin; initialRule: AutomationRule; taskId?: string;
	requestClose: (force?: boolean) => void;
	onDirtyChange: (dirty: boolean) => void;
	onSaved?: (task: AutomationTask, created: boolean) => void;
}) {
	const service = plugin.automation;
	const state = useSyncExternalStore(service.subscribe, service.snapshot);
	const sessions = plugin.services.orchestration.sessions;
	const modelGroups = useChatModel(plugin).groups;
	const [conversations, setConversations] = useState<ConversationSummary[]>([]);
	const [rule, setRule] = useState(initialRule);
	const [skills, setSkills] = useState<SkillInfo[]>([]);
	const [filterText, setFilterText] = useState(() => initialRule.kind === 'hook' && initialRule.hook.frontmatterFilter
		? stringify(initialRule.hook.frontmatterFilter) : '');
	const [filterInvalid, setFilterInvalid] = useState(false);
	const [advancedErrors, setAdvancedErrors] = useState(0);
	const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
	const [focusErrors, setFocusErrors] = useState(0);
	const [saving, setSaving] = useState(false);
	const form = useRef<HTMLFormElement>(null);
	const ready = state.status === 'ready';
	const selected = taskId ? state.tasks.find(task => task.id === taskId) : undefined;
	const dirty = filterInvalid || JSON.stringify(rule) !== JSON.stringify(initialRule);
	const { models, value: modelValue, available } = modelChoices(modelGroups, rule);
	const modelAvailable = available || rule.kind === 'hook' && rule.hook.action === 'command';
	const hookEditor = initialRule.kind === 'note' || initialRule.kind === 'hook';
	const commands = useMemo(() => hookEditor ? (obsidianCommands(plugin.app)?.listCommands?.() ?? [])
		.map(({ id, name }) => ({ value: id, label: name })).sort((a, b) => a.label.localeCompare(b.label)) : [], [plugin, hookEditor]);

	useEffect(() => {
		let active = true;
		void sessions.listConversations().then(rows => {
			if (active) setConversations(rows.filter(row => !row.archived && !row.kind));
		}, () => {});
		return () => { active = false; };
	}, [sessions]);
	useEffect(() => {
		if (!hookEditor) return;
		let active = true;
		void plugin.services.orchestration.skills.list([], '').then(items => {
			if (active) setSkills(items.filter(skill => skill.enabled && skill.manual && skill.sourceKind !== 'installer'));
		}, console.error);
		return () => { active = false; };
	}, [plugin, hookEditor]);

	useEffect(() => {
		const view = form.current?.ownerDocument.defaultView;
		const frame = view?.requestAnimationFrame(() => {
			form.current?.querySelector<HTMLInputElement>('[data-field="title"] input')?.focus();
		});
		return () => { if (frame !== undefined) view?.cancelAnimationFrame(frame); };
	}, []);

	useLayoutEffect(() => {
		if (focusErrors) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
	}, [focusErrors]);

	function apply(next: AutomationRule) {
		setRule(next);
		onDirtyChange(filterInvalid || JSON.stringify(next) !== JSON.stringify(initialRule));
	}
	function updateFilter(value: string) {
		if (rule.kind !== 'hook') return;
		setFilterText(value);
		try {
			const parsed = value.trim() ? parse(value) as unknown : {};
			if (!hookScalars(parsed)) throw new Error('Invalid filter');
			const next = { ...rule, hook: { ...rule.hook, frontmatterFilter: Object.keys(parsed).length ? parsed : undefined } };
			setFilterInvalid(false);
			setRule(next);
			onDirtyChange(JSON.stringify(next) !== JSON.stringify(initialRule));
		} catch {
			setFilterInvalid(true);
			onDirtyChange(true);
		}
	}

	function touch(key: string) {
		setTouched(current => current.has(key) ? current : new Set([...current, key]));
	}

	const folders = useMemo(() => hookEditor ? plugin.app.vault.getAllFolders()
		.filter(folder => isVisibleVaultRelativePath(folder.path) && isPublicVaultItem(plugin.app.vault, folder)).map(folder => folder.path).sort() : [],
		[plugin, hookEditor]);
	const checkSchedule = !taskId || !sameSchedule(initialRule, rule);
	const minuteStart = Math.floor(state.now / minute) * minute;
	const issues = useMemo(() => ruleIssues(rule, minuteStart, checkSchedule), [rule, minuteStart, checkSchedule]);
	const issueMap = Object.fromEntries(issues.map(issue => [issue === 'past' ? 'date' : issue, issue]));
	if (rule.kind === 'note' && !folders.includes(rule.folder)) issueMap.folder = 'folder';
	if (rule.kind === 'hook') {
		if (rule.hook.trigger !== 'agent-turn-ended') {
			if (filterInvalid) issueMap['hook-filter'] = 'hook-filter';
			if (rule.hook.folder && !folders.includes(rule.hook.folder)) issueMap.folder = 'folder';
		}
		if (rule.hook.action === 'agent-task' && rule.hook.outputPath && !hookOutputPath(rule.hook.outputPath, plugin.app.vault.configDir)) {
			issueMap['hook-output'] = 'hook-output';
		}
	}
	if (!hookEditor && rule.target === 'conversation' && !conversations.some(row => row.id === rule.conversationId)) issueMap.conversation = 'conversation';
	const fieldErrors: Partial<Record<string, (typeof issues)[number] | 'model' | typeof requiredTitle>> = Object.fromEntries(
		Object.entries(issueMap).filter(([key]) => touched.has(key)));
	if (fieldErrors.title && !rule.title.trim()) fieldErrors.title = requiredTitle;
	if (!modelAvailable && touched.has('model')) fieldErrors.model = 'model';

	const scheduled = rule.kind === 'scheduled' ? rule.schedule : undefined;
	const previewNext = useMemo(() => {
		if (!scheduled || scheduled.frequency === 'custom') return;
		if (selected?.status === 'ended' && !checkSchedule) return;
		if (selected && !checkSchedule && selected.nextAt !== undefined) return selected.nextAt;
		try {
			return occurrence(scheduled, checkSchedule ? minuteStart : selected?.anchor ?? minuteStart, minuteStart);
		} catch { return undefined; }
	}, [scheduled, checkSchedule, selected, minuteStart]);
	const queue = idleQueue(state.tasks);
	const preview = hookEditor ? undefined : scheduled ? scheduled.frequency === 'custom' ? undefined : fieldErrors.date === 'past'
		? tr('automation-past-error') : previewNext === undefined ? tr('automation-next-placeholder')
			: selected?.status === 'paused' ? tr('automation-paused-next', { time: dateTime(previewNext, state.now, scheduled.zone) })
				: tr('automation-next', { time: dateTime(previewNext, state.now, scheduled.zone), remaining: timeUntil(previewNext, state.now) })
		: selected?.running ? tr('automation-running-lock') : selected?.status === 'ended' ? taskSummary(selected, state.now, queue)
			: selected ? [taskSummary(selected, state.now, queue), idleMessage(selected, state)].join(' · ') : tr('automation-idle-preview');

	async function save(event: SubmitEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!ready || saving || selected?.running) return;
		if (taskId && !dirty) { requestClose(true); return; }
		const now = Date.now();
		const failures = new Set([...Object.keys(issueMap), ...ruleIssues(rule, now, checkSchedule).map(issue => issue === 'past' ? 'date' : issue)]);
		if (!modelAvailable || failures.size) {
			const all = [...failures, ...(!modelAvailable ? ['model'] : [])];
			setTouched(current => new Set([...current, ...all]));
			if (hookEditor) setAdvancedErrors(count => count + 1);
			setFocusErrors(value => value + 1);
			return;
		}
		setSaving(true);
		try {
			const task = await service.edit(taskId, rule);
			onSaved?.(task, !taskId);
			requestClose(true);
			new Notice(tr('automation-saved', { title: task.rule.title }));
		} catch {
			new Notice(tr('automation-action-failed'));
		} finally {
			setSaving(false);
		}
	}

	const canSave = ready && !saving && !selected?.running && (taskId ? dirty : true);
	const skillOptions = skills.map(skill => ({ value: skill.id, label: skill.displayName ?? skill.name }));
	if (rule.kind === 'hook') for (const id of rule.hook.skillIds ?? []) {
		if (!skillOptions.some(option => option.value === id)) skillOptions.push({ value: id, label: id });
	}
	return <form ref={form} noValidate className="scribe-automation-editor-form" onSubmit={event => { void save(event); }}>
		{selected?.running && <p className="scribe-automation-editor-note" role="status">
			{tr('automation-running-lock')}
		</p>}
		<RuleForm rule={rule} disabled={!ready || saving || !!selected?.running} update={apply} touch={touch}
			issues={fieldErrors} models={models} modelValue={modelValue} conversations={conversations} folders={folders} preview={preview}
			commands={commands} skills={skillOptions} filterText={filterText} onFilterChange={updateFilter} showHookAdvanced={advancedErrors} />
		<footer className="scribe-automation-editor-actions">
			<Button onClick={() => requestClose()}>{tr('cancel')}</Button>
			<Button variant="primary" type="submit" disabled={!canSave}>{tr(taskId ? 'save' : 'automation-create-submit')}</Button>
		</footer>
	</form>;
}

export function openAutomationEditor(plugin: ScribeAiPlugin, options: AutomationEditorOptions, callbacks?: AutomationEditorCallbacks): Modal {
	const modal = new Modal(plugin.app);
	modal.modalEl.addClass('scribe-automation-editor-modal');
	modal.setTitle(tr(options.rule.kind === 'scheduled' ? 'automation-configure-scheduled' : options.rule.kind === 'idle' ? 'automation-configure-idle' : 'automation-create-note'));
	const root = createModalContentRoot(modal, plugin.app.keymap);
	const finish = modal.close.bind(modal);
	let dirty = false;
	const close = () => {
		if (!dirty) { finish(); return; }
		confirmAction(plugin.app, {
			title: tr('automation-dirty'), message: tr('automation-discard-confirm'),
			confirmText: tr('automation-discard'), cancelText: tr('cancel'),
			onConfirm: () => { dirty = false; finish(); },
		});
	};
	modal.close = close;
	modal.onClose = () => { root.unmount(); callbacks?.onClose?.(); };
	root.render(<AutomationEditor plugin={plugin} initialRule={options.rule} taskId={options.taskId}
		requestClose={force => { if (force) { dirty = false; finish(); } else close(); }}
		onDirtyChange={value => { dirty = value; }} onSaved={callbacks?.onSaved} />);
	modal.open();
	return modal;
}
