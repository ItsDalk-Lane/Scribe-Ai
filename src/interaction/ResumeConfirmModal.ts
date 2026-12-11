import { bindDisclosureSummary } from '../ui/host/disclosurePosition';
import { tr } from './locales/translate';
import { ButtonComponent, Modal } from 'obsidian';
import type { App } from 'obsidian';
import { createHostDialogLayout } from '../ui/host/nativeControls';
import { listItemClass } from '../ui/presentation';
import type { Message, ResumePreview } from '../types';
import { uiText } from './uiText';

export function confirmResume(app: App, preview: ResumePreview, signal: AbortSignal, labelsOverride: {
	title?: string; confirm?: string; disclosure?: string; scope?: string;
} = {}): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	const text = uiText();
	const { address, request, source } = preview;
	const labels: Record<Message['role'], string> = {
		system: text.chatResumeRules, user: text.chatYou, assistant: text.chatAssistant, tool: text.chatStepResult,
	};
	return new Promise((resolve) => {
		const modal = new Modal(app);
		modal.modalEl.addClass('scribe-resume-modal');
		let approved = false;
		const close = () => modal.close();
		modal.onClose = () => {
			signal.removeEventListener('abort', close);
			resolve(approved && !signal.aborted);
		};
		modal.titleEl.setText(labelsOverride.title ?? text.chatResumeReview);
		const { body, actions } = createHostDialogLayout(modal.contentEl);
		const destination = body.createEl('p');
		destination.createEl('strong', { text: text.chatResumeAddress });
		destination.createDiv({ cls: 'scribe-chat-content', text: address });
		destination.createDiv({ text: request.model });
		body.createEl('p', { text: labelsOverride.disclosure ?? text.chatResumeDisclosure });

		if (source.refs.length) {
			modal.modalEl.addClass('scribe-resume-with-scope');
			const scope = body.createEl('details');
			bindDisclosureSummary(scope.createEl('summary', { text: labelsOverride.scope ?? text.chatResumeScope }));
			const paths = scope.createEl('ul');
			for (const ref of source.refs) paths.createEl('li', { cls: listItemClass(), text: ref.path });
		}
		body.createEl('h3', { text: text.chatResumeContents });
		const contents = body.createDiv({
			cls: 'scribe-resume-contents',
			attr: { role: 'region', 'aria-label': text.chatResumeContents, tabindex: '0' },
		});
		const messages: Message[] = request.system ? [{ role: 'system', content: request.system }, ...request.messages] : request.messages;
		for (const [index, message] of messages.entries()) {
			const images = request.images?.references.get(index - Number(Boolean(request.system))) ?? [];
			const data = [message.content, ...(message.toolCalls ?? []).map((call) => `${call.name} ${JSON.stringify(call.input)}`),
				...images.map(({ kind, path }) => tr('image-attachment-if-available') + ' · '
					+ (kind === 'pasted' || kind === 'tool' ? path.split('/').at(-1) : path)),
			];
			contents.createEl('strong', { text: message.toolName ?? labels[message.role] });
			contents.createEl('pre', { cls: 'scribe-chat-pre', text: data.filter(Boolean).join('\n') });
		}
		new ButtonComponent(actions).setButtonText(text.cancel).onClick(close);
		new ButtonComponent(actions).setClass('mod-cta').setButtonText(labelsOverride.confirm ?? text.chatResume).onClick(() => {
			approved = true;
			close();
		});
		signal.addEventListener('abort', close, { once: true });
		modal.open();
		if (signal.aborted) close();
	});
}
