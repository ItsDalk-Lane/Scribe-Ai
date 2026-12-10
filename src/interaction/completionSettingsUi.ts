import { tr } from './locales/translate';
import { Setting } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { DiscardReason } from '../orchestration/completion/reconcile';
import { completionBaseUrl, normalizeCompletionSettings, type CompletionSettings } from '../orchestration/completion/settings';
import { keyBinding } from '../orchestration/completion/trigger';
import { chatModelKey } from '../orchestration/settings/thinking';
import { renderCredentialLink } from './credentialLink';
import { errorText } from './skills/dialog';
import { uiText } from './uiText';

const discardLabels: Record<DiscardReason, string> = {
	unsupported: tr('unsupported-position'),
	circuit_open: tr('circuit-open'),
	aborted: tr('cancelled'),
	timeout: tr('timed-out'),
	http_error: tr('request-failed'),
	finish_reason: tr('untrusted-finish-reason'),
	empty: tr('empty'),
	no_boundary: tr('no-safe-boundary'),
	unbalanced_markdown: tr('unbalanced-markers'),
	unclosed_fence: tr('unclosed-fence'),
	duplicate_suffix: tr('duplicates-suffix'),
	block_conflict: tr('block-conflict'),
	stale: tr('document-changed'),
	unverified_fact: tr('no-unique-fact-in-this-note'),
};

/** 服务设置里的「自动补全」页：只放配置项，管线本身在 orchestration/completion。 */
export function renderCompletionSettings(panel: HTMLElement, plugin: ScribeAiPlugin): () => void {
	const group = panel.createDiv({ cls: 'scribe-settings-group' });
	const current = () => normalizeCompletionSettings(plugin.services.settings.completion);
	const status = group.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	let disposed = false;
	const save = async (update: (value: CompletionSettings) => CompletionSettings) => {
		try {
			await plugin.saveCompletionSettings(update);
			status.empty();
			return true;
		} catch (error) {
			if (!disposed) status.setText(errorText(error));
			return false;
		}
	};

	new Setting(group).setName(tr('enable-auto-completion'))
		.setDesc(tr('pressing-the-trigger-key-sends-the-note-text-around'))
		.addToggle((toggle) => toggle.setValue(current().enabled).onChange(async (enabled) => {
			if (!await save((value) => ({ ...value, enabled }))) toggle.setValue(current().enabled);
		}));
	new Setting(group).setName(tr('completion-auto-trigger'))
		.addToggle((toggle) => toggle.setValue(current().autoTrigger).onChange(async (autoTrigger) => {
			if (!await save((value) => ({ ...value, autoTrigger }))) toggle.setValue(current().autoTrigger);
		}));

	const trigger = new Setting(group).setName(tr('trigger-key'))
		.setDesc(tr('press-it-to-request-a-completion-and-press-it'));
	trigger.addText((entry) => {
		entry.setValue(current().triggerKey);
		entry.inputEl.readOnly = true;
		entry.inputEl.setAttribute('aria-label', tr('trigger-key'));
		let recording = false;
		entry.inputEl.addEventListener('focus', () => {
			recording = true;
			entry.setValue(tr('press-a-key'));
		});
		entry.inputEl.addEventListener('blur', () => {
			recording = false;
			entry.setValue(current().triggerKey);
		});
		entry.inputEl.addEventListener('keydown', (event) => {
			if (!recording) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.key === 'Escape') { entry.inputEl.blur(); return; }
			const binding = keyBinding(event);
			// 只按了修饰键时继续等真正的那一下。
			if (!binding) return;
			recording = false;
			void save((value) => ({ ...value, triggerKey: binding })).then((saved) => {
				if (disposed) return;
				entry.setValue(saved ? current().triggerKey : binding);
				entry.inputEl.blur();
			});
		});
	});

	const modelRow = new Setting(group).setName(tr('completion-backend')).setDesc(tr('completion-model-eligibility'));
	const fimSettings = group.createDiv();
	const { settings, communication, completion } = plugin.services;
	const providerLabels = new Map(communication.models.providers().map(({ id, label }) => [id, label]));
	modelRow.addDropdown((dropdown) => {
		const options = new Map<string, NonNullable<CompletionSettings['promptModel']>>();
		dropdown.selectEl.setAttribute('aria-label', tr('completion-backend'));
		dropdown.addOption('', tr('completion-deepseek-native'));
		for (const [providerId, models] of Object.entries(settings.providerModels)) {
			const label = settings.communication.providerNames[providerId] ?? providerLabels.get(providerId) ?? providerId;
			for (const model of models) {
				const selection = { providerId, model };
				if (!completion.canUsePromptModel(selection)) continue;
				const key = chatModelKey(providerId, model);
				options.set(key, selection);
				dropdown.addOption(key, `${label} / ${model}`);
			}
		}
		const unavailable = dropdown.selectEl.createEl('option', { text: tr('saved-model-unavailable'), attr: { value: 'unavailable' } });
		unavailable.disabled = true;
		const refresh = () => {
			const model = current().promptModel;
			const key = model ? chatModelKey(model.providerId, model.model) : '';
			unavailable.hidden = !key || options.has(key);
			dropdown.setValue(unavailable.hidden ? key : unavailable.value);
			fimSettings.hidden = Boolean(model);
		};
		refresh();
		dropdown.onChange(async (key) => {
			const promptModel = options.get(key);
			if (key && (!promptModel || !completion.canUsePromptModel(promptModel))) { refresh(); return; }
			dropdown.setDisabled(true);
			await save((value) => ({ ...value, promptModel }));
			if (disposed) return;
			refresh();
			dropdown.setDisabled(false);
		});
	});

	const credential = new Setting(fimSettings).setName(tr('completion-api-key'));
	const describeCredential = () => {
		const reuse = current().credentialId === undefined
			&& Boolean(plugin.services.settings.communication.credentialIds.deepseek);
		credential.setDesc(reuse ? tr('uses-the-deepseek-key-linked-in-model-settings') : '');
	};
	renderCredentialLink(plugin.app, credential.controlEl, credential.nameEl, {
		text: uiText(),
		read: () => current().credentialId ?? plugin.services.settings.communication.credentialIds.deepseek ?? '',
		change: async (id) => {
			await save((value) => ({ ...value, credentialId: id || null }));
			if (!disposed) describeCredential();
		},
	});
	describeCredential();

	const textRow = (name: string, description: string, read: () => string, write: (value: string) => Promise<boolean>,
		validate?: (typed: string) => string | undefined) => {
		new Setting(fimSettings).setName(name).setDesc(description).addText((entry) => {
			entry.setValue(read());
			entry.inputEl.addEventListener('change', () => {
				const typed = entry.getValue().trim();
				status.empty();
				const invalid = validate?.(typed);
				if (invalid) { status.setText(invalid); return; }
				if (typed === read()) { entry.setValue(typed); return; }
				void write(typed).then((saved) => { if (!disposed) entry.setValue(saved ? read() : typed); });
			});
		});
	};
	textRow(tr('endpoint'), tr('deepseek-beta-endpoint-for-fill-in-the-middle-requests'),
	() => current().baseUrl, (value) => save((config) => ({ ...config, baseUrl: value })),
	(typed) => completionBaseUrl(typed) === typed.replace(/\/+$/u, '') ? undefined
		: tr('enter-an-https-url-without-credentials-http-is-allowed'));
	textRow(tr('model'), tr('model-used-for-completion'),
		() => current().model, (value) => save((config) => ({ ...config, model: value })),
		(typed) => typed ? undefined : tr('enter-a-model-name'));

	const numberRow = (name: string, description: string, min: number, max: number, step: number,
		read: () => number, write: (value: number) => void, parent = group) => {
		new Setting(parent).setName(name).setDesc(description).addText((entry) => {
			entry.inputEl.type = 'number';
			entry.inputEl.min = String(min);
			entry.inputEl.max = String(max);
			entry.inputEl.step = String(step);
			entry.setValue(String(read()));
			entry.inputEl.addEventListener('change', () => {
				const value = Number(entry.inputEl.value);
				if (!Number.isFinite(value) || value < min || value > max) entry.setValue(String(read()));
				else write(value);
			});
		});
	};
	numberRow(tr('temperature'), tr('higher-is-more-varied-try-0-2-0-7'),
		0, 2, 0.1, () => current().temperature, (value) => void save((config) => ({ ...config, temperature: value })), fimSettings);
	numberRow(tr('timeout-ms'), tr('discard-the-completion-silently-after-this-long-three-consecutive'),
	1000, 30_000, 500, () => current().timeoutMs, (value) => void save((config) => ({ ...config, timeoutMs: value })));

	const advanced = group.createDiv({ cls: 'scribe-search-advanced' });
	new Setting(advanced).setName(tr('fall-back-to-clause-punctuation'))
		.setDesc(tr('when-output-is-cut-by-length-and-no-sentence'))
		.addToggle((toggle) => toggle.setValue(current().clauseFallback).onChange(async (clauseFallback) => {
			if (!await save((value) => ({ ...value, clauseFallback }))) toggle.setValue(current().clauseFallback);
		}));
	new Setting(advanced).setName(tr('include-headings-and-related-text'))
		.setDesc(tr('can-send-the-note-name-section-headings-and-a'))
		.addToggle((toggle) => toggle.setValue(current().includeHeadingContext).onChange(async (includeHeadingContext) => {
			if (!await save((value) => ({ ...value, includeHeadingContext }))) toggle.setValue(current().includeHeadingContext);
		}));

	const metrics = new Setting(advanced).setName(tr('recent-completions'))
		.setDesc(tr('no-completions-yet'));
	const paintMetrics = () => {
		const { total, lengthShare, cacheHitRate, medianMs, p95Ms, discards } = plugin.services.completion.metrics();
		if (!total) return;
		const percent = (value: number) => Math.round(value * 100) + '%';
		metrics.setDesc(tr('completion-metrics', {
			total, lengthShare: percent(lengthShare), cacheHitRate: percent(cacheHitRate), medianMs, p95Ms,
		}) + (discards.length ? tr('completion-metrics-discarded', {
			counts: discards.map(([reason, count]) => `${discardLabels[reason]} ${count}`).join(tr('list-separator')),
		}) : ''));
	};
	paintMetrics();
	const unsubscribe = plugin.services.completion.subscribe(() => { if (!disposed) paintMetrics(); });

	return () => {
		disposed = true;
		unsubscribe();
		group.remove();
	};
}
