import { embeddingProfile, validBedrockProfile, type EmbeddingOptions } from '../communication/embeddingProfiles';
import { embeddingFailure, EmbeddingValidationError } from '../communication/embeddings';
import type { ModelService } from '../types';
import { createHostButton, createHostInput } from '../ui/host/nativeControls';
import { formField } from './modelConfigFields';
import { tr } from './locales/translate';

export function renderEmbeddingFields(fields: HTMLElement, provider: string, model: string, address: string,
	draft: EmbeddingOptions, change: () => void) {
	const profile = embeddingProfile(provider, model, address);
	const field = (label: string, value: string, placeholder: string, update: (text: string) => void) => {
		const control = formField(fields, label);
		const input = createHostInput(control, { type: 'text', value, placeholder, attr: { 'aria-label': label, spellcheck: 'false' } });
		input.addEventListener('input', () => { update(input.value.trim()); change(); });
		return { input, control };
	};
	const resource = (key: 'accountId' | 'projectId' | 'deployment' | 'region' | 'gatewayId', label: string, placeholder: string) => {
		const { input } = field(label, draft[key] ?? '', placeholder, value => { draft[key] = value || undefined; });
		if (key === 'deployment' && provider === 'amazon-bedrock') {
			const validate = () => input.setCustomValidity(!input.value.trim() || validBedrockProfile(input.value.trim()) ? '' : tr('embedding-test-protocol'));
			input.addEventListener('input', validate);
			validate();
			return;
		}
		input.pattern = key === 'accountId' ? '[a-fA-F0-9]{32}' : '[a-zA-Z0-9][a-zA-Z0-9_.:\\-]{0,199}';
	};
	if (provider === 'azure' || provider.startsWith('volcengine-')) resource('deployment', tr('embedding-deployment'), model);
	if (provider === 'amazon-bedrock') {
		resource('region', tr('embedding-region'), 'us-east-1');
		resource('deployment', tr('embedding-profile'), model);
	}
	if (provider === 'google-vertex') {
		resource('projectId', tr('embedding-project'), tr('automatic'));
		resource('region', tr('embedding-region'), 'us-central1');
	}
	if (provider.startsWith('cloudflare-')) resource('accountId', tr('embedding-account'), tr('automatic'));
	if (provider === 'cloudflare-ai-gateway') resource('gatewayId', 'Gateway ID', tr('automatic'));
	const numeric = (key: 'batchSize' | 'timeoutSeconds' | 'dimensions', label: string, min: number, max: number, initial: number) => {
		const { input, control } = field(label, String(draft[key] ?? ''), String(initial), text => {
			draft[key] = text ? Number(text) : undefined;
		});
		input.type = 'number';
		input.min = String(min);
		input.max = String(max);
		input.step = '1';
		input.inputMode = 'numeric';
		input.title = `${min} – ${max}`;
		if (key === 'batchSize') control.createSpan({ text: tr('embedding-batch-unit'), cls: 'scribe-dialog-muted' });
	};
	const size = profile.defaultDimensions;
	if (profile.dimensions && size) {
		const label = tr('embedding-dimensions');
		const choices = formField(fields, label, true).createDiv({ cls: 'scribe-choice-group', attr: { role: 'group', 'aria-label': label } });
		const sizes = profile.dimensions;
		const buttons = sizes.map(n => {
			const button = createHostButton(choices, '', 'default', 'sm');
			button.setText(String(n));
			button.addEventListener('click', () => {
				draft.dimensions = n === size ? undefined : n;
				refresh();
				change();
			});
			return button;
		});
		const refresh = () => buttons.forEach((button, i) => {
			const active = (draft.dimensions ?? size) === sizes[i];
			button.setAttribute('aria-pressed', String(active));
			button.setAttribute('data-variant', active ? 'primary' : 'default');
		});
		refresh();
	} else if (profile.dimensionRange && size) {
		numeric('dimensions', tr('embedding-dimensions'), profile.dimensionRange.min, profile.dimensionRange.max, size);
	}
	if (size) fields.createDiv({ cls: 'scribe-dialog-muted', text: tr('embedding-default-size', { n: size }) });
	if (profile.batchLimit > 1) numeric('batchSize', tr('embedding-batch-size'), 1, profile.batchLimit, Math.min(8, profile.batchLimit));
	const limits = [tr('embedding-batch-limit', { n: profile.batchLimit }),
		profile.inputLimit && tr('embedding-input-limit', { n: profile.inputLimit.toLocaleString() }),
		profile.totalLimit && tr('embedding-total-limit', { n: profile.totalLimit.toLocaleString() })];
	fields.createDiv({ cls: 'scribe-dialog-muted', text: limits.filter(Boolean).join(' · ') });
	numeric('timeoutSeconds', tr('embedding-timeout'), 1, 600, 60);
	fields.createDiv({ cls: 'scribe-dialog-muted', text: tr(profile.restricted ? 'source-restricted'
		: provider === 'opencode-go' ? 'embedding-go-info' : 'embedding-index-ok') });
	fields.createDiv({ cls: 'scribe-dialog-muted', text: tr('embedding-test-hint') });
}

export async function checkEmbeddings(service: ModelService, providerId: string, model: string, signal: AbortSignal,
	control?: import('../communication/embeddingLimits').Control) {
	if (!service.embed) throw new Error(tr('embedding-provider-error'));
	const base = { providerId, model, signal, control };
	const sample = '周六下午三点在图书馆举办读书会。';
	const [first] = await service.embed({ ...base, query: false, input: [sample] });
	const dimensions = first!.length;
	const [other, match] = await service.embed({ ...base, dimensions, query: false, input: ['葡萄适合种植在排水良好的土壤中。', sample] });
	const [query] = await service.embed({ ...base, dimensions, query: true, input: ['读书会在哪里举行？'] });
	const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);
	if (dot(first!, match!) < dot(first!, other!)) throw new EmbeddingValidationError(tr('embedding-test-protocol'));
	return { dimensions, related: dot(query!, match!) > dot(query!, other!) };
}

export function embeddingTestError(error: unknown) {
	switch (embeddingFailure(error)) {
		case 'meter': return tr('source-meter');
		case 'quota': return tr('source-quota');
		case 'budget': return tr('source-budget');
		case 'denied': return tr('embedding-test-denied');
		case 'rate-limit': return tr('embedding-test-limited');
		case 'invalid': return tr('embedding-test-protocol');
		case 'timeout': return tr('source-timeout');
		default: return tr('embedding-provider-error');
	}
}
