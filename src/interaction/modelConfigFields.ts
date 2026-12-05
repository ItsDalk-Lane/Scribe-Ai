import { tr } from './locales/translate';
import { selectUiText, type Localized } from './uiLanguage';
import { DropdownComponent, ToggleComponent } from 'obsidian';
import { ARK_ASR_URL, ARK_TTS_URL } from '../communication/arkSpeech';
import { ARK_IMAGE_URL, ARK_VIDEO_URL } from '../communication/arkVisual';
import { mediaFields, type MediaAdapter, type MediaOperation } from '../communication/mediaApi';
import { DEFAULT_MEDIA_VOICE, IMAGE_FORMATS, IMAGE_SIZES, SPEECH_OUTPUT_FORMATS, VIDEO_RATIOS, imageBackgrounds,
	resolveSpeechRecognitionOptions, resolveSpeechSynthesisOptions, speechSampleRates, videoDurationLimit, videoResolutions }
	from '../orchestration/settings/mediaSettings';
import type { ModelOverride } from '../types';
import { createHostInput } from '../ui/host/nativeControls';

export const ARK_MEDIA_CONNECTIONS = {
	image: { address: ARK_IMAGE_URL, protocol: 'HTTP' },
	video: { address: ARK_VIDEO_URL, protocol: 'HTTP' },
	'speech-synthesis': { address: ARK_TTS_URL, protocol: 'HTTP' },
	'speech-recognition': { address: ARK_ASR_URL, protocol: 'WebSocket' },
};

export type MediaModelFields = Pick<ModelOverride, 'imageDefaults' | 'videoDefaults' | 'voice' | 'speechSynthesis' | 'speechRecognition'>;

export function mediaOperationLabel(operation: MediaOperation): string {
	const labels: Record<MediaOperation, Localized<string>> = {
		image: ['Image generation', '图片生成', '圖片生成'], 'image-edit': ['Image editing', '图片编辑', '圖片編輯'],
		video: ['Video generation', '视频生成', '影片生成'], 'video-edit': ['Video editing', '视频编辑', '影片編輯'],
		'speech-synthesis': ['Speech synthesis', '语音合成', '語音合成'], 'speech-recognition': ['Speech recognition', '语音识别', '語音辨識'],
	};
	return selectUiText(labels[operation]);
}

export function formField(container: HTMLElement, label: string, stacked = false, labelId?: string): HTMLDivElement {
	const field = container.createDiv({ cls: stacked ? 'scribe-form-field is-stacked' : 'scribe-form-field' });
	field.createEl('label', { text: label, attr: labelId ? { id: labelId } : undefined });
	return field.createDiv({ cls: 'scribe-form-control' });
}

function selectOption<T extends string>(container: HTMLElement, label: string, options: readonly T[], current: T | undefined,
	change: (value: T | undefined) => void, display: (value: T) => string = (value) => value) {
	const dropdown = new DropdownComponent(formField(container, label));
	dropdown.selectEl.setAttribute('aria-label', label);
	dropdown.addOption('', tr('service-default'));
	for (const value of options) dropdown.addOption(value, display(value));
	return dropdown.setValue(current ?? '').onChange((value) => change(options.find((option) => option === value)));
}

function renderImageFields(fields: HTMLElement, model: string, draft: MediaModelFields): void {
	const options = draft.imageDefaults ??= {};
	const sizeLabel = tr('image-size');
	const size = options.size;
	const preset = IMAGE_SIZES.find((value) => value === size);
	selectOption(fields, sizeLabel, [...IMAGE_SIZES, 'custom'],
		preset ?? (size ? 'custom' : undefined), (value) => {
			const isCustom = value === 'custom';
			customRow?.toggleClass('scribe-hidden', !isCustom);
			options.size = isCustom ? input.value.trim() || undefined : value;
			if (isCustom) input.focus();
		}, (value) => value === 'custom' ? tr('custom') : value);
	const customLabel = tr('width-height-pixels');
	const custom = formField(fields, customLabel);
	const customRow = custom.parentElement;
	const input = createHostInput(custom, { type: 'text', value: size && !preset ? size : '' }, 'scribe-full-input');
	input.setAttribute('aria-label', customLabel);
	input.placeholder = '2048×2048';
	customRow?.toggleClass('scribe-hidden', !size || Boolean(preset));
	input.addEventListener('input', () => { options.size = input.value.trim() || undefined; });
	selectOption(fields, tr('image-format'), IMAGE_FORMATS, options.format,
		(value) => { options.format = value; }, (value) => value.toUpperCase());
	selectOption(fields, tr('image-background'), imageBackgrounds(model), options.background,
		(value) => { options.background = value; }, (value) => {
			if (value === 'auto') return tr('automatic');
			return value === 'transparent' ? tr('transparent') : tr('opaque');
		});
}

function renderVideoFields(fields: HTMLElement, model: string, draft: MediaModelFields): void {
	const options = draft.videoDefaults ??= {};
	selectOption(fields, tr('video-resolution'), videoResolutions(model), options.resolution,
		(value) => { options.resolution = value; }, (value) => value === '4k' ? '4K' : value);
	const durations = ['-1', ...Array.from({ length: videoDurationLimit(model) - 3 }, (_, index) => String(index + 4))];
	selectOption(fields, tr('video-duration'), durations, options.duration === undefined ? undefined : String(options.duration),
		(value) => { options.duration = value === undefined ? undefined : Number(value); },
		(value) => value === '-1' ? tr('automatic-duration') : tr('value-seconds', { value }));
	selectOption(fields, tr('video-aspect-ratio'), VIDEO_RATIOS, options.ratio,
		(value) => { options.ratio = value; }, (value) => value === 'adaptive' ? tr('adaptive') : value);
	const audio = options.generateAudio === undefined ? undefined : options.generateAudio ? 'with-audio' : 'silent';
	selectOption(fields, tr('video-audio'), ['with-audio', 'silent'], audio,
		(value) => { options.generateAudio = value === undefined ? undefined : value === 'with-audio'; },
		(value) => value === 'with-audio' ? tr('with-audio') : tr('silent'));
}

function renderSpeechSynthesisFields(fields: HTMLElement, draft: MediaModelFields): void {
	const options = draft.speechSynthesis ??= resolveSpeechSynthesisOptions();
	const voiceLabel = tr('synthesis-voice');
	const voiceField = formField(fields, voiceLabel);
	const voice = createHostInput(voiceField, { type: 'text', value: draft.voice ?? '' }, 'scribe-full-input');
	voice.setAttribute('aria-label', voiceLabel);
	voice.placeholder = DEFAULT_MEDIA_VOICE;
	voiceField.createDiv({ cls: 'scribe-dialog-muted', text: tr('enter-a-voice-id-supported-by-agent-plan-leave') });
	voice.addEventListener('input', () => { draft.voice = voice.value.trim() || undefined; });

	const formatLabel = tr('output-format');
	const format = new DropdownComponent(formField(fields, formatLabel));
	format.selectEl.setAttribute('aria-label', formatLabel);
	for (const value of SPEECH_OUTPUT_FORMATS) format.addOption(value, value === 'ogg_opus' ? 'OGG Opus' : value.toUpperCase());
	format.setValue(options.format);

	const sampleRateLabel = tr('sample-rate');
	const sampleRate = new DropdownComponent(formField(fields, sampleRateLabel));
	sampleRate.selectEl.setAttribute('aria-label', sampleRateLabel);
	const updateSampleRates = () => {
		const rates = speechSampleRates(options.format);
		if (!rates.includes(options.sampleRate)) options.sampleRate = resolveSpeechSynthesisOptions({ format: options.format }).sampleRate;
		sampleRate.selectEl.empty();
		for (const rate of rates) sampleRate.addOption(String(rate), `${rate / 1_000} kHz`);
		sampleRate.setValue(String(options.sampleRate)).setDisabled(rates.length === 1);
	};
	updateSampleRates();
	format.onChange((value) => {
		const chosen = SPEECH_OUTPUT_FORMATS.find((entry) => entry === value);
		if (!chosen) return;
		options.format = chosen;
		updateSampleRates();
	});
	sampleRate.onChange((value) => {
		const rate = Number(value);
		if (speechSampleRates(options.format).includes(rate)) options.sampleRate = rate;
	});

	for (const [key, label] of [['speechRate', tr('speech-rate-adjustment')],
		['loudnessRate', tr('volume-adjustment')]] as const) {
		const input = createHostInput(formField(fields, label), {
			type: 'number', value: String(options[key]), attr: { min: '-50', max: '100', step: '1' },
		}, 'scribe-full-input');
		input.setAttribute('aria-label', label);
		input.placeholder = '0';
		input.addEventListener('input', () => { options[key] = input.validity?.badInput ? NaN : Number(input.value); });
	}
}

function renderSpeechRecognitionFields(fields: HTMLElement, draft: MediaModelFields): void {
	const options = draft.speechRecognition ??= resolveSpeechRecognitionOptions();
	for (const [key, label] of [['enablePunctuation', tr('automatic-punctuation')],
		['normalizeText', tr('text-normalization')],
		['showUtterances', tr('sentence-segments')]] as const) {
		const toggle = new ToggleComponent(formField(fields, label));
		toggle.toggleEl.setAttribute('aria-label', label);
		toggle.setValue(options[key]).onChange((enabled) => { options[key] = enabled; });
	}
}

export function renderMediaModelFields(fields: HTMLElement, model: string, type: keyof typeof ARK_MEDIA_CONNECTIONS, draft: MediaModelFields): void {
	if (type === 'image') renderImageFields(fields, model, draft);
	else if (type === 'video') renderVideoFields(fields, model, draft);
	else if (type === 'speech-synthesis') renderSpeechSynthesisFields(fields, draft);
	else renderSpeechRecognitionFields(fields, draft);
}

export function renderProviderMediaFields(container: HTMLElement, adapter: MediaAdapter, model: string,
	draft: NonNullable<ModelOverride['mediaOptions']>): void {
	const values = draft[adapter.operation] ??= {};
	const operation = mediaOperationLabel(adapter.operation);
	const titleId = `scribe-media-defaults-${crypto.randomUUID()}`;
	const group = container.createDiv({
		cls: 'scribe-dialog-fields', attr: { role: 'group', 'aria-labelledby': titleId, 'aria-label': operation },
	});
	group.createDiv({ cls: 'scribe-settings-group-title', text: operation, attr: { id: titleId } });
	for (const field of mediaFields(adapter, model)) {
		const label = selectUiText(field.label);
		const control = formField(group, label);
		if (field.choices || field.type === 'boolean') {
			const choices = field.choices ?? [true, false];
			const dropdown = new DropdownComponent(control);
			dropdown.selectEl.setAttribute('aria-label', label);
			dropdown.addOption('', field.default === undefined ? tr('service-default') : String(field.default));
			for (const option of choices) dropdown.addOption(String(option), typeof option === 'boolean'
				? option ? tr('yes') : tr('no') : String(option));
			dropdown.setValue(values[field.key] === undefined ? '' : String(values[field.key])).onChange((value) => {
				const option = choices.find((candidate) => String(candidate) === value);
				if (option === undefined) delete values[field.key];
				else values[field.key] = option;
			});
			continue;
		}
		const number = field.type === 'number';
		const input = createHostInput(control, {
			type: number ? 'number' : 'text', value: String(values[field.key] ?? ''),
			attr: { ...(number && { step: 'any' }), ...(field.min !== undefined && { min: String(field.min) }),
				...(field.max !== undefined && { max: String(field.max) }) },
		}, 'scribe-full-input');
		input.setAttribute('aria-label', label);
		input.placeholder = String(field.default ?? '');
		input.addEventListener('input', () => {
			const text = input.value.trim();
			if (number && input.validity?.badInput) values[field.key] = NaN;
			else if (!text) delete values[field.key];
			else values[field.key] = number ? Number(text) : text;
		});
	}
}
