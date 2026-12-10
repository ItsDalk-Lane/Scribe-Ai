import { Modal, Setting } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { statusLabel } from './components/SubagentsPanel';
import { tr } from './locales/translate';
import { subagentUiText } from './subagentUiText';
import { uiText } from './uiText';

const priorities = ['approval', 'question', 'error', 'review', 'work'];

export function openSubagentSupervisor(plugin: ScribeAiPlugin): Modal {
	const sessions = plugin.services.orchestration.sessions;
	const controls = sessions.subagents;
	const modal = new Modal(plugin.app).setTitle(tr('background-agent-supervisor'));
	let closed = false;
	let revision = '';
	let titles = new Map<string, string>();
	const draw = () => {
		if (closed) return;
		const rows = (controls?.supervisor?.() ?? []).sort((a, b) => priorities.indexOf(a.attention) - priorities.indexOf(b.attention));
		const signature = JSON.stringify([rows, [...titles]]);
		if (revision === signature) return;
		revision = signature;
		modal.contentEl.empty();
		if (!rows.length) modal.contentEl.createEl('p', { text: tr('background-agent-supervisor-empty') });
		const text = subagentUiText();
		for (const row of rows) {
			const state = row.attention === 'approval' ? uiText().chatTimelineApproval : row.attention === 'question' ? text.noticeKinds.question
				: row.attention === 'review' ? text.reviewLabels.pending : statusLabel(row);
			const title = titles.get(row.conversationId);
			new Setting(modal.contentEl).setName(row.name).setDesc(title ? `${state} · ${title}` : state)
				.addButton(button => button.setButtonText(text.inspect).onClick(() => {
					modal.close();
					plugin.openSubagent(row.conversationId, row.agentId);
				}));
		}
	};
	const stop = controls?.watchSupervisor?.(draw);
	modal.onClose = () => { closed = true; stop?.(); };
	modal.open();
	draw();
	void sessions.listConversations().then(rows => { titles = new Map(rows.map(({ id, title }) => [id, title])); draw(); }, () => undefined);
	return modal;
}
