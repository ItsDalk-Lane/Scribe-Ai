import { DisclosureSummary } from '../ui/Disclosure';
import { existingContentText } from './uiLanguage';
import { isReadOnlyMcpTool } from '../tools/external/mcpTools';
import { tr } from './locales/translate';
import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { App, FileSystemAdapter } from 'obsidian';
import { Component, type ReactNode } from 'react';
import type ScribeAiPlugin from '../main';
import { isModelAvailable } from '../orchestration/settings/modelAvailability';
import { BUILTIN_SUBAGENT_ROLES, normalizeSubagentSettings } from '../orchestration/settings/subagentSettings';
import { isWithinPath, normalizeVaultRelativePath } from '../tools/support/pathUtils';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { ListItem } from '../ui/ListItem';
import { createHostContentRoot } from '../ui/host/createHostContentRoot';
import { stripGoalReport } from './chatGoal';
import { stripPlanMarkers } from './chatPlan';
import ChatMarkdown from './components/ChatMarkdown';
import FileChanges from './components/FileChanges';
import { mcpStatus, mcpTypeLabels, type McpServerView, type McpSettingsManager } from './mcpSettingsControls';
import type { SlashTargetChoice } from './slashCommands';
import { slashCommandText } from './slashCommandText';
import type { SlashUi } from './slashUi';
import { uiText } from './uiText';
import type { NoteChange, RunState, SavedRun, TaskTarget } from '../types';

function mountSlashContent(host: HTMLElement, content: (revision: number, isCurrent: () => boolean) => ReactNode,
	subscribe?: (refresh: () => void) => () => void) {
	const root = createHostContentRoot(host);
	let revision = 0;
	let mounted = true;
	const refresh = () => {
		if (!mounted) return;
		const current = ++revision;
		root.render(content(current, () => mounted && current === revision));
	};
	refresh();
	const unsubscribe = subscribe?.(refresh);
	return () => {
		mounted = false;
		try { unsubscribe?.(); }
		finally { root.unmount(); }
	};
}

export async function showSlashSummary(app: App, ui: SlashUi, title: string, summary: string): Promise<boolean> {
	return ui.panel(title, (host) => mountSlashContent(host, () => <ChatMarkdown app={app} content={summary} />), 'reading');
}

export async function openScribeSettings(plugin: ScribeAiPlugin): Promise<boolean> {
	// Obsidian 的插件设置页使用宿主的设置管理器打开。
	const { setting } = plugin.app as App & {
		setting?: { open?: () => unknown; openTabById?: (id: string) => unknown };
	};
	if (typeof setting?.open !== 'function' || typeof setting.openTabById !== 'function') {
		throw new Error(tr('open-scribe-ai-from-obsidian-settings'));
	}
	await setting.open();
	await setting.openTabById(plugin.manifest.id);
	return true;
}

export function showSlashMcp(plugin: ScribeAiPlugin, ui: SlashUi): Promise<boolean> {
	return ui.panel(slashCommandText().commandLabel('mcp'), (host) => drawSlashMcp(host, plugin.services.tools.mcp));
}

type McpSelection = TaskTarget | { promptServerId: string };

export async function chooseSlashMcp(plugin: ScribeAiPlugin, ui: SlashUi,
	request: <T>(run: (signal: AbortSignal) => Promise<T>) => Promise<T>): Promise<TaskTarget | { prompt: string } | undefined> {
	const manager = plugin.services.tools.mcp;
	const choice = await ui.custom<McpSelection>(slashCommandText().commandLabel('mcp'), (host, select) => drawSlashMcp(host, manager, select));
	if (!choice || !('promptServerId' in choice) || !manager) return choice && 'kind' in choice ? choice : undefined;
	const session = manager.promptSession(choice.promptServerId);
	const options = await request((signal) => session.list(signal));
	if (!options.length) throw new Error(tr('this-service-has-no-available-prompt-templates'));
	const chosen = await ui.choose(tr('choose-mcp-prompt-template'), options,
		({ name, title, description }) => [title ?? name, description].filter(Boolean).join(' · '), true);
	if (!chosen) return;
	const fields: [string, string][] = [];
	for (const { name, description, required } of chosen.arguments ?? []) {
		const value = await ui.prompt([name, description, required ? tr('required') : tr('optional')].filter(Boolean).join(' · '));
		if (value === undefined) return;
		if (!value.trim() && required) throw new Error(tr('enter-name', { name }));
		if (value.trim()) fields.push([name, value]);
	}
	const args = Object.fromEntries(fields);
	const label = chosen.title ?? chosen.name;
	if (!await ui.confirm(tr('expand-mcp-prompt'),
		[tr('load-label-from-server-its-arguments-will-be-sent', { label, server: session.server }),
		...(fields.length ? [JSON.stringify(args, null, 2)] : [])].join('\n\n'), tr('expand'))) return;
	const body = await request((signal) => session.expand(chosen.name, args, signal));
	return { prompt: existingContentText(`MCP 提示模板「${session.server} / ${label}」`, `MCP prompt “${session.server} / ${label}”`) + '\n\n' + body };
}

function mcpSlashTarget(view: McpServerView): SlashTargetChoice {
	const { server, state } = view;
	const status = mcpStatus(view, false);
	return {
		target: { kind: 'mcp', id: server.id, label: server.name },
		description: mcpTypeLabels[server.type],
		reason: state === 'ready' ? undefined : status,
	};
}

function agentSlashTargets(plugin: ScribeAiPlugin): SlashTargetChoice[] {
	const { settings, communication } = plugin.services;
	const { mode, roles: custom } = normalizeSubagentSettings(settings.subagents);
	const roles = new Map([...BUILTIN_SUBAGENT_ROLES, ...custom].map((role) => [role.name, role]));
	return [...roles.values()].map(({ name, description, model }) => ({
		target: { kind: 'agent', id: name, label: name },
		description,
		reason: mode === 'off' ? tr('subagents-are-off')
			: model && !isModelAvailable(settings, model, communication.models.modelType)
				? tr('configured-model-unavailable') : undefined,
	}));
}

export function readOnlyMcpTargets(plugin: ScribeAiPlugin): SlashTargetChoice[] {
	return plugin.services.tools.mcp?.snapshot()
		.filter(({ state, tools }) => state === 'ready' && tools.some((tool) => tool.enabled && (isReadOnlyMcpTool(tool) || tool.readOnlyMark?.active)))
		.map(mcpSlashTarget) ?? [];
}

export function getSlashTargets(plugin: ScribeAiPlugin): SlashTargetChoice[] {
	return [...(plugin.services.tools.mcp?.snapshot().map(mcpSlashTarget) ?? []), ...agentSlashTargets(plugin)];
}

interface SlashMcpListProps {
	host: HTMLElement;
	revision: number;
	servers: readonly McpServerView[];
	select?: (value: McpSelection) => void;
}

type SlashMcpFocus = { id: string; document: Document } | null;

class SlashMcpList extends Component<SlashMcpListProps, object, SlashMcpFocus> {
	override getSnapshotBeforeUpdate(): SlashMcpFocus {
		const { host } = this.props;
		const { activeElement } = host.ownerDocument;
		const id = host.contains(activeElement) ? activeElement?.getAttribute('data-target-id') : undefined;
		return id ? { id, document: host.ownerDocument } : null;
	}

	override componentDidUpdate(_previous: SlashMcpListProps, _state: object, focus: SlashMcpFocus) {
		const { host } = this.props;
		const doc = host.ownerDocument;
		if (!focus || doc !== focus.document || doc.activeElement !== doc.body || !host.isConnected) return;
		Array.from(host.querySelectorAll<HTMLButtonElement>('button[data-target-id]:not(:disabled)'))
			.find(button => button.dataset.targetId === focus.id)?.focus({ preventScroll: true });
	}

	override render() {
		const { servers, select, revision } = this.props;
		if (!servers.length) {
			return <EmptyState className="scribe-slash-mcp-empty">{tr('no-mcp-services-configured-yet')}</EmptyState>;
		}
		return <div key={revision} className="scribe-slash-panel-list" role="list">
			{servers.map((view) => {
				const { server, state } = view;
				const choice = mcpSlashTarget(view);
				const contents = <>
					<span className="scribe-mcp-status-dot" data-state={state} aria-hidden="true" />
					<strong>{server.name}</strong>
					<span className="scribe-mcp-type">{mcpTypeLabels[server.type]}</span>
					<span className="scribe-slash-mcp-status">{mcpStatus(view, false)}</span>
				</>;
				return <ListItem as="div" key={server.id}>
					{select ? <Button variant="ghost" className="scribe-slash-mcp-row" disabled={Boolean(choice.reason)}
						data-target-id={server.id} onClick={() => select(choice.target)}>{contents}</Button>
						: <div className="scribe-slash-mcp-row">{contents}</div>}
					{select && state === 'ready' && view.prompts
						&& <Button variant="ghost" className="scribe-slash-mcp-row" onClick={() => select({ promptServerId: server.id })}>
							{tr('choose-prompt-template')}
						</Button>}
				</ListItem>;
			})}
		</div>;
	}
}

function drawSlashMcp(host: HTMLElement, manager?: McpSettingsManager, select?: (value: McpSelection) => void) {
	return mountSlashContent(host, (revision, isCurrent) => <SlashMcpList host={host} revision={revision}
		servers={manager?.snapshot() ?? []} select={select && (value => { if (isCurrent()) select(value); })} />,
	manager ? refresh => manager.subscribe(refresh) : undefined);
}

export function chooseSlashAgent(plugin: ScribeAiPlugin, ui: SlashUi): Promise<TaskTarget | undefined> {
	return ui.custom<TaskTarget>(slashCommandText().commandLabel('agents'), (host, select) =>
		mountSlashContent(host, (revision, isCurrent) => {
			const off = plugin.services.settings.subagents?.mode === 'off';
			return <>
				{off && <p className="scribe-slash-panel-message">{tr('subagents-are-off-enable-them-in-scribe-ai-settings')}</p>}
				<div key={revision} className="scribe-slash-panel-list" role="list">
					{agentSlashTargets(plugin).map(({ target, description, reason }) => <ListItem as="div" key={target.id}>
						<Button variant="ghost" className="scribe-slash-agent-row" disabled={Boolean(reason)}
							onClick={() => { if (isCurrent()) select(target); }}>
							<strong>{target.label}</strong>
							<span className="scribe-slash-agent-description">{[description, off ? undefined : reason].filter(Boolean).join(' · ')}</span>
						</Button>
					</ListItem>)}
				</div>
			</>;
		}, refresh => plugin.subscribeSettings(refresh)));
}

export async function showSlashWarnings(plugin: ScribeAiPlugin, ui: SlashUi): Promise<boolean> {
	const rows = plugin.services.communication.transport.logs().filter(({ error, phase }) => error || phase === 'error').slice(-20).reverse();
	return ui.show(uiText().diagnostics, rows.length ? rows.map(({ at, error, status }) =>
		[new Date(at).toLocaleTimeString(), status, error].filter(Boolean).join(' · ')) : [uiText().noDiagnostics]);
}

export function writableNotePath(path: string, configDir: string): string | undefined {
	const normalized = normalizeVaultRelativePath(path);
	if (!normalized || path.includes('\\') || Array.from(path).some((value) => value.charCodeAt(0) < 32) || path.split('/').includes('..')
		|| normalized === configDir || normalized.startsWith(`${configDir}/`)) return;
	return normalized.endsWith('.md') ? normalized : `${normalized}.md`;
}

export function transcriptMarkdown(runs: readonly SavedRun[]): string {
	return runs.flatMap(({ request, state }) => [
		`## ${existingContentText('你', 'You')}\n\n${request.instruction}`,
		...state.messages.flatMap(({ role, content, incomplete, subagentActivity }, index) => {
			if (!content.trim() || incomplete || subagentActivity) return [];
			if (role === 'assistant') return [`## ${existingContentText('助手', 'Assistant')}\n\n${stripPlanMarkers(stripGoalReport(content))}`];
			return role === 'user' && index > 0 ? [`## ${existingContentText('你', 'You')}\n\n${content}`] : [];
		}),
	]).join('\n\n');
}

export async function exportSlash(app: App, runs: readonly SavedRun[], path: string, title: string, ui: SlashUi): Promise<boolean> {
	if (!runs.length) throw new Error(tr('there-is-no-conversation-to-export'));
	const safeTitle = Array.from(title, (value) => value.charCodeAt(0) < 32 ? ' ' : value).join('').replace(/[<>:"/\\|?*]/gu, ' ');
	const suggested = `${safeTitle.trim().slice(0, 80) || 'Scribe AI'}.md`;
	const root = await realpath((app.vault.adapter as FileSystemAdapter).getBasePath());
	let entered: string | undefined = path || await ui.prompt(tr('save-conversation-to-vault'), suggested);
	while (entered !== undefined) {
		const target = writableNotePath(entered, app.vault.configDir);
		if (!target) throw new Error(tr('enter-a-markdown-path-within-the-vault'));
		const parent = resolve(root, dirname(target));
		if (!isWithinPath(root, parent) || await realpath(parent) !== parent) {
			throw new Error(tr('choose-a-regular-folder-within-the-vault'));
		}
		if (!app.vault.getAbstractFileByPath(target)) {
			let file;
			try {
				file = await app.vault.create(target, `# ${title}\n\n${transcriptMarkdown(runs)}\n`);
			} catch (error) {
				if (!app.vault.getAbstractFileByPath(target)) throw error;
			}
			if (file) {
				await app.workspace.getLeaf('tab').openFile(file).catch(() => {});
				return true;
			}
		}
		entered = await ui.prompt(tr('a-note-already-exists-choose-another-name'), target);
	}
	return false;
}

export function slashNoteChanges(runs: readonly SavedRun[], live?: RunState | null) {
	return [...runs.map(({ state }) => state), ...(live ? [live] : [])].flatMap(({ messages }) =>
		messages.flatMap(({ noteChange }) => noteChange ? [noteChange] : []));
}

export async function showSlashDiff(changes: NoteChange[], ui: SlashUi): Promise<boolean> {
	if (!changes.length) throw new Error(tr('no-note-changes-have-been-recorded-for-this-chat'));
	return ui.panel(tr('note-changes-in-this-chat'), (host) => {
		const root = createHostContentRoot(host);
		root.render(<>{changes.map((change, index) => <details className="scribe-slash-file-diff" key={index} open={index === changes.length - 1}>
			<DisclosureSummary>{change.path}</DisclosureSummary>
			 {change.sideOperation && <p>{tr('from-side-chat')} · {change.sideOperation}
				{change.backup && <> · <bdi>{change.backup}</bdi></>}</p>}
			{'omitted' in change ? <p>{change.sideOperation ? tr('operation-recorded-content-diff-unavailable')
				: tr('this-change-was-too-large-to-record-in-full')}</p>
				: <FileChanges before={change.before} after={change.after} />}
		</details>)}</>);
		return () => root.unmount();
	}, 'reading');
}

export function reviewChanges(changes: NoteChange[]): string {
	const parts = changes.flatMap((change) => 'omitted' in change ? change.sideOperation
		? [JSON.stringify({ sideChat: true, path: change.path, operation: change.sideOperation, backup: change.backup })] : []
		: [createTwoFilesPatch(change.path, change.path, change.before ?? '', change.after, undefined, undefined, { context: 3 })]);
	const material = parts.join('\n');
	if (material.length > 28_000 || parts.length < changes.length) {
		throw new Error(tr('these-changes-are-too-large-for-one-review-choose'));
	}
	return material;
}
