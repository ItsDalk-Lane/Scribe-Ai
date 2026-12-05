import { displayMcpConfigError } from '../tools/external/mcpConfigText';
import { selectUiText } from './uiLanguage';
import { tr } from './locales/translate';
import { createHostInput, createHostSegmentedRadio, createHostSegmentedRadioGroup } from '../ui/host/nativeControls';
import type { App } from 'obsidian';
import { extractMcpArgumentSecrets } from '../tools/external/mcpArgumentSecrets';
import { confirmAction } from './ConfirmModal';
import type ScribeAiPlugin from '../main';

export type McpSettingsManager = NonNullable<ScribeAiPlugin['services']['tools']['mcp']>;
export type McpServerView = ReturnType<McpSettingsManager['snapshot']>[number];

export const mcpTypeLabels = { stdio: 'STDIO', http: 'HTTP', sse: 'SSE' } as const;

export async function setMcpEnabled(app: App, manager: McpSettingsManager, server: McpServerView['server'], enabled: boolean) {
	if (enabled && server.type === 'stdio') {
		const preview = JSON.stringify({ command: server.command, args: extractMcpArgumentSecrets(server.args).args ?? [],
			cwd: server.cwd ?? '.', envVars: server.envVars, secretRefs: server.secretRefs }, null, 2)
			.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
		const approved = await new Promise<boolean>((answer) => confirmAction(app, {
			title: tr('allow-this-local-service-on-this-device'),
			message: tr('this-program-will-run-with-your-account-permissions-the') + '\n' + preview,
			confirmText: tr('allow-startup'), cancelText: tr('cancel'),
			onConfirm: () => answer(true), onClose: () => answer(false),
		}));
		if (!approved) return;
	}
	await manager.setEnabled(server.id, enabled, server);
}

export function mcpSegments<T extends string>(parent: HTMLElement, label: string, options: readonly (readonly [T, string])[], change: (value: T) => void) {
	parent.addClass('scribe-ui');
	const group = createHostSegmentedRadioGroup(parent, 'scribe-settings-segments-' + crypto.randomUUID());
	group.setAttribute('aria-label', label);
	const controls = options.map(([value, name]) => ({ value, ...createHostSegmentedRadio(group, value, name) }));
	let selected: T | undefined;
	function setValue(next: T | undefined) {
		selected = next;
		for (const { input, value } of controls) input.checked = value === next;
	}
	for (const { input, content, value } of controls) {
		content.id = `${group.name}-${value}-label`;
		input.setAttribute('aria-labelledby', content.id);
		input.addEventListener('click', () => {
			// Native activation checks the radio before click. Keep the applied choice until the caller updates it.
			setValue(selected);
			change(value);
		});
		// Chromium does not click an already checked radio on Space.
		let reselectOnRelease = false;
		input.addEventListener('keydown', (event) => {
			if (event.key !== ' ' || event.defaultPrevented) {
				reselectOnRelease = false;
				return;
			}
			if (!event.repeat) reselectOnRelease = input.checked;
			if (reselectOnRelease) event.preventDefault();
		});
		input.addEventListener('blur', () => { reselectOnRelease = false; });
		input.addEventListener('keyup', (event) => {
			if (event.key !== ' ') return;
			const reselect = reselectOnRelease;
			reselectOnRelease = false;
			if (!reselect || event.defaultPrevented) return;
			event.preventDefault();
			input.click();
		});
	}
	return { setValue, controls };
}

export function mcpSearch(parent: HTMLElement, label: string, change: (query: string) => void): HTMLInputElement {
	const container = parent.createDiv({ cls: 'search-input-container' });
	const input = createHostInput(container, { type: 'search' }, 'scribe-mcp-search');
	input.placeholder = label;
	input.setAttribute('aria-label', label);
	input.addEventListener('input', () => change(input.value.trim().toLowerCase()));
	return input;
}

export function mcpStatus(view?: McpServerView, includeError = true): string {
	const state = view?.state ?? 'disabled';
	const status = {
		disabled: tr('disabled'), connecting: tr('connecting'),
		ready: tr('connected'), auth: tr('sign-in-required'),
		error: tr('connection-failed'),
	}[state];
	return includeError && view?.error ? status + ' · ' + displayMcpConfigError(view.error, selectUiText) : status;
}
