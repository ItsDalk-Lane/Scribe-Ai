import { SecretComponent, type App } from 'obsidian';
import { drawIcon } from '../ui/host/drawIcon';
import { createHostBadge, createHostButton, createHostIconButton } from '../ui/host/nativeControls';
import type { UiText } from './uiText';

export function renderCredentialLink(app: App, parent: HTMLElement, name: HTMLElement | null, options: {
	text: Pick<UiText, 'credentialLink' | 'credentialLinked' | 'credentialUnlink'>;
	read: () => string;
	change: (id: string) => void | Promise<void>;
	isLinked?: () => boolean;
}): void {
	const { text, read, change, isLinked } = options;
	name?.addClass('scribe-ui');
	const dot = name && createHostBadge(name, 'done', 'scribe-secret-dot', { 'aria-hidden': 'true' });
	const row = parent.createDiv({ cls: 'scribe-secret-row scribe-ui' });
	const host = row.createDiv({ cls: 'scribe-secret-host' });
	const picker = new SecretComponent(app, host);
	const link = createHostButton(row, 'scribe-secret-button');
	const unlink = createHostIconButton(row, 'trash-2', text.credentialUnlink, drawIcon, 'scribe-secret-unlink');

	const paint = () => {
		const id = read();
		picker.setValue(id);
		const linked = isLinked?.() ?? Boolean(id && app.secretStorage.getSecret(id));
		link.setText(linked ? text.credentialLinked : text.credentialLink);
		link.toggleClass('is-linked', linked);
		unlink.toggleClass('scribe-hidden', !linked);
		dot?.toggleClass('scribe-hidden', !linked);
	};
	const update = async (id: string) => {
		link.disabled = unlink.disabled = true;
		try {
			await change(id);
		} finally {
			paint();
			link.disabled = unlink.disabled = false;
		}
	};
	link.addEventListener('click', () => host.querySelector('button')?.click());
	picker.onChange((id) => update(id ?? ''));
	unlink.addEventListener('click', () => {
		void update('').then(() => link.focus());
	});
	paint();
}
