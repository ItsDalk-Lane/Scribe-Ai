import type { JSONSchema } from 'json-schema-to-ts';
import type { MediaAdapter, MediaField, MediaOperation } from '../../communication/mediaApi';
import { videoMime } from '../../communication/modelVideo';
import type { ToolCallOrigin, ToolImpact } from '../../types';
import { isPlainObject, omitUnsetOptions } from '../defineTool';
import { legacyCall } from '../toolCompatibility';
import { ToolError } from '../toolErrors';

type MediaSourceKind = 'none' | 'image-file' | 'image-url' | 'video-file' | 'video-url' | 'audio-file' | 'audio-url';

export interface MediaSourceSpec {
	readonly kind: MediaSourceKind;
	readonly required: boolean;
	readonly field?: 'referenceImage' | 'sourcePath' | 'sourceUrl' | 'audioPath';
}

type MediaSchema = Exclude<JSONSchema, boolean>;
type MediaObjectSchema = MediaSchema & {
	type: 'object';
	properties: Record<string, MediaSchema>;
	required?: readonly string[];
	additionalProperties: false;
};

export interface MediaBranchSpec {
	readonly role: 'generate' | 'edit';
	readonly mediaKind: 'image' | 'video';
	readonly model: string;
	readonly source: MediaSourceSpec;
	/** Top-level option properties (legacy Ark Agent Plan tools). */
	readonly topOptions?: Readonly<Record<string, MediaSchema>>;
	/** Nested `parameters` fields (configured MediaAdapter tools). */
	readonly parameterFields?: readonly MediaField[];
	/** Parameter keys required by the adapter that currently have neither a default nor a saved override. */
	readonly requiredParameterKeys?: readonly string[];
	/** Optional branch-specific normalization run before schema validation. */
	readonly adapt?: (args: Record<string, unknown>) => void;
	readonly writesFile: boolean;
}

interface ResolvedMediaBranch {
	readonly branch: MediaBranchSpec;
	readonly source: string | undefined;
}

const MEDIA_PROMPT_SCHEMA = { type: 'string', minLength: 1, maxLength: 8_000 } as const;
const sourceSchema = { type: 'string', minLength: 1 } as const;
const nonEnglishText = /[\p{Script=Han}。，、；：（）]/u;

export function adapterSourceSpec(adapter: MediaAdapter): MediaSourceSpec {
	if (!adapter.input) return { kind: 'none', required: false };
	const kind: MediaSourceKind = adapter.input === 'image' ? 'image-file'
		: adapter.input === 'video' ? 'video-file'
			: adapter.input === 'audio' ? 'audio-file'
				: adapter.input;
	const field = adapter.input.endsWith('-url') ? 'sourceUrl'
		: adapter.operation === 'speech-recognition' ? 'audioPath'
			: adapter.input === 'image' && (adapter.operation === 'image' || adapter.operation === 'video') ? 'referenceImage'
				: 'sourcePath';
	const required = adapter.operation.endsWith('-edit')
		|| adapter.operation.startsWith('speech-')
		|| adapter.requiresSource === true;
	return { kind, required, field };
}

function readsLocalFile(kind: MediaSourceKind): boolean {
	return kind === 'image-file' || kind === 'video-file' || kind === 'audio-file';
}

/** 静态上界（withSource=true）与单次调用实际影响共用同一推导，保证静态不弱化、动态不提权。 */
export function branchEffects(branch: Pick<MediaBranchSpec, 'source' | 'writesFile'>, withSource = true): readonly ToolImpact[] {
	const effects: ToolImpact[] = ['network'];
	if (withSource && readsLocalFile(branch.source.kind)) effects.push('file-read');
	if (branch.writesFile) effects.push('file-write');
	return effects;
}

export function combinedEffects(branches: readonly Pick<MediaBranchSpec, 'source' | 'writesFile'>[]): readonly ToolImpact[] {
	const set = new Set<ToolImpact>();
	for (const branch of branches) for (const effect of branchEffects(branch)) set.add(effect);
	return (['network', 'file-read', 'file-write'] as const).filter((effect) => set.has(effect));
}

function fieldLabel(field: MediaField): string {
	return typeof field.label === 'string' ? field.label : field.label[0];
}

function fieldType(field: MediaField): 'string' | 'number' | 'boolean' {
	return field.type ?? (typeof field.choices?.[0] === 'number' ? 'number' : 'string');
}

function mediaFieldSchema(field: MediaField): MediaSchema {
	const type = fieldType(field);
	return {
		type,
		description: fieldLabel(field),
		...(field.choices && { enum: [...field.choices] }),
		...(!field.choices && type === 'string' && { minLength: 1, maxLength: 1_000 }),
		...(field.min !== undefined && { minimum: field.min }),
		...(field.max !== undefined && { maximum: field.max }),
	};
}

export function missingRequiredParameterKeys(fields: readonly MediaField[], saved: unknown): readonly string[] {
	const record = isPlainObject(saved) ? saved : undefined;
	return fields
		.filter((field) => field.required && field.default === undefined && record?.[field.key] === undefined)
		.map((field) => field.key);
}

function buildParametersSchema(
	fields: readonly MediaField[],
	requiredKeys: readonly string[] = [],
	description?: string,
): MediaObjectSchema | undefined {
	if (!fields.length) return undefined;
	return {
		type: 'object',
		...(description && { description }),
		properties: Object.fromEntries(fields.map((field) => [field.key, mediaFieldSchema(field)])),
		...(requiredKeys.length > 0 && { required: [...requiredKeys] }),
		additionalProperties: false,
	};
}

function standaloneSourceDescription(source: MediaSourceSpec): string {
	if (source.kind.endsWith('-url')) return 'Public HTTPS media URL explicitly provided by the user this turn.';
	return 'Full path to a media file explicitly attached this turn.';
}

export function buildStandaloneMediaSchema(
	operation: MediaOperation,
	source: MediaSourceSpec,
	fields: readonly MediaField[],
	requiredParameterKeys: readonly string[],
): MediaObjectSchema {
	const promptKey = operation === 'speech-recognition' ? undefined : operation === 'speech-synthesis' ? 'text' : 'prompt';
	const parameters = buildParametersSchema(fields, requiredParameterKeys);
	const properties: Record<string, MediaSchema> = {
		...(promptKey && { [promptKey]: MEDIA_PROMPT_SCHEMA }),
		...(source.field && { [source.field]: { type: 'string', minLength: 1, description: standaloneSourceDescription(source) } }),
		...(parameters && { parameters }),
	};
	const required = [
		...(promptKey ? [promptKey] : []),
		...(source.required && source.field ? [source.field] : []),
		...(requiredParameterKeys.length > 0 ? ['parameters'] : []),
	];
	return { type: 'object', properties, required, additionalProperties: false };
}

function appendNote(schema: MediaSchema, note: string): MediaSchema {
	const base = typeof schema.description === 'string' && schema.description.trim() ? schema.description.trim() : '';
	if (!base) return { ...schema, description: note };
	const separator = /[.!?]$/u.test(base) ? ' ' : '. ';
	return { ...schema, description: `${base}${separator}${note}` };
}

function compactChoices(choices: readonly (string | number)[]): string {
	if (choices.some((value) => typeof value === 'string' && nonEnglishText.test(value))) return 'see enum values';
	if (choices.every((value): value is number => typeof value === 'number' && Number.isInteger(value)) && choices.length > 6) {
		const sorted = [...new Set(choices)].sort((a, b) => a - b);
		const runs: string[] = [];
		let start = sorted[0]!;
		let prev = start;
		for (let i = 1; i <= sorted.length; i++) {
			const next = sorted[i];
			if (next === prev + 1) {
				prev = next;
				continue;
			}
			runs.push(prev - start >= 2 ? `${start}..${prev}` : start === prev ? String(start) : `${start}, ${prev}`);
			if (next !== undefined) {
				start = next;
				prev = next;
			}
		}
		return runs.join(', ');
	}
	return choices.map(String).join(', ');
}

function summarizeFieldConstraint(field: MediaField, required: boolean): string {
	const type = fieldType(field);
	const core = field.choices ? compactChoices(field.choices)
		: type === 'number'
			? (field.min !== undefined && field.max !== undefined ? `${field.min}..${field.max}`
				: field.min !== undefined ? `>= ${field.min}`
					: field.max !== undefined ? `<= ${field.max}` : 'number')
			: type;
	return required ? `${core} (required)` : core;
}

function sameChoices(a?: readonly (string | number)[], b?: readonly (string | number)[]): boolean {
	if (!a && !b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((value, index) => value === b[index]);
}

function sameField(a: MediaField, b: MediaField, aRequired: boolean, bRequired: boolean): boolean {
	return fieldType(a) === fieldType(b)
		&& aRequired === bRequired
		&& a.min === b.min
		&& a.max === b.max
		&& sameChoices(a.choices, b.choices);
}

function numericBounds(field: MediaField): { min?: number; max?: number } {
	if (field.choices?.every((value): value is number => typeof value === 'number')) {
		return { min: Math.min(...field.choices), max: Math.max(...field.choices) };
	}
	return { min: field.min, max: field.max };
}

function mergeConflictingField(gen: MediaField, edit: MediaField, genRequired: boolean, editRequired: boolean): MediaSchema {
	const gType = fieldType(gen);
	const eType = fieldType(edit);
	const description = `${fieldLabel(gen)}. Generation accepts ${summarizeFieldConstraint(gen, genRequired)}. Editing accepts ${summarizeFieldConstraint(edit, editRequired)}.`;
	if (gType !== eType) {
		return { description, anyOf: [mediaFieldSchema(gen), mediaFieldSchema(edit)] };
	}
	if (gen.choices && edit.choices) {
		return { type: gType, description, enum: [...new Set([...gen.choices, ...edit.choices])] };
	}
	if (gType === 'number') {
		const gBounds = numericBounds(gen);
		const eBounds = numericBounds(edit);
		const min = gBounds.min !== undefined && eBounds.min !== undefined ? Math.min(gBounds.min, eBounds.min) : undefined;
		const max = gBounds.max !== undefined && eBounds.max !== undefined ? Math.max(gBounds.max, eBounds.max) : undefined;
		return { type: 'number', description, ...(min !== undefined && { minimum: min }), ...(max !== undefined && { maximum: max }) };
	}
	if (gType === 'string') return { type: 'string', description, minLength: 1, maxLength: 1_000 };
	return { type: 'boolean', description };
}

function mergeParametersSchema(
	genFields: readonly MediaField[],
	editFields: readonly MediaField[],
	genRequiredKeys: readonly string[],
	editRequiredKeys: readonly string[],
): MediaObjectSchema | undefined {
	if (!genFields.length && !editFields.length) return undefined;
	const genMap = new Map(genFields.map((field) => [field.key, field]));
	const editMap = new Map(editFields.map((field) => [field.key, field]));
	const genReq = new Set(genRequiredKeys);
	const editReq = new Set(editRequiredKeys);
	const properties: Record<string, MediaSchema> = {};
	const required: string[] = [];
	let differs = false;
	for (const key of new Set([...genMap.keys(), ...editMap.keys()])) {
		const g = genMap.get(key);
		const e = editMap.get(key);
		if (g && e) {
			const gIsReq = genReq.has(key);
			const eIsReq = editReq.has(key);
			if (sameField(g, e, gIsReq, eIsReq)) {
				properties[key] = mediaFieldSchema(g);
			} else {
				differs = true;
				properties[key] = mergeConflictingField(g, e, gIsReq, eIsReq);
			}
			if (gIsReq && eIsReq) required.push(key);
		} else if (g) {
			differs = true;
			properties[key] = appendNote(mediaFieldSchema(g), genReq.has(key) ? 'Required for generation. Omit when editing.' : 'Generate only. Omit when editing.');
		} else if (e) {
			differs = true;
			properties[key] = appendNote(mediaFieldSchema(e), editReq.has(key) ? 'Required for editing. Omit when generating.' : 'Edit only. Omit when generating.');
		}
	}
	return {
		type: 'object',
		...(differs && { description: 'Use only the options for the selected operation. Saved defaults apply to omitted optional fields.' }),
		properties,
		...(required.length > 0 && { required }),
		additionalProperties: false,
	};
}

function singleBranchSourceDescription(branch: MediaBranchSpec): string {
	const { source, role, mediaKind } = branch;
	if (source.kind === 'image-url') return 'Public HTTPS image URL explicitly provided by the user this turn to edit.';
	if (source.kind === 'video-url') return 'Public HTTPS video URL explicitly provided by the user this turn to edit.';
	if (source.kind === 'video-file') return 'Full path to a video file explicitly attached this turn to edit.';
	if (role === 'edit') return 'Full path to an image explicitly attached this turn (or a verified output from this chat) to edit.';
	if (mediaKind === 'video') {
		if (branch.topOptions) return 'First frame: full path to an image attached this turn or a verified output from this chat. Omit for text only.';
		return source.required
			? 'Full path to an image explicitly attached this turn (required by this video model).'
			: 'Full path to an image explicitly attached this turn to use as the first frame. Omit to generate from scratch.';
	}
	return source.required
		? 'Full path to an image explicitly attached this turn (required by this image model).'
		: 'Full path to an image explicitly attached this turn or an output from this chat the user asked to reuse. Omit to generate from scratch.';
}

function combinedSourceDescription(mediaKind: 'image' | 'video', generate: MediaBranchSpec, edit: MediaBranchSpec): string {
	if (mediaKind === 'image') {
		const editPart = edit.source.kind === 'image-url'
			? 'Public HTTPS image URL explicitly provided by the user this turn to edit.'
			: 'Full path to an image explicitly attached this turn (or a verified output from this chat) to edit.';
		return `${editPart} Omit to generate from scratch.`;
	}
	const editPart = edit.source.kind === 'video-url'
		? 'a public HTTPS video URL explicitly provided this turn (video editing)'
		: 'full path to an attached video file (video editing)';
	if (generate.source.kind === 'none') {
		return edit.source.kind === 'video-url'
			? 'Public HTTPS video URL explicitly provided this turn to edit. Omit for text-to-video generation. This model does not accept image inputs.'
			: 'Full path to an attached video file to edit. Omit for text-to-video generation. This model does not accept image inputs.';
	}
	if (generate.source.required) return `Provide a full path to an attached image for video generation or ${editPart}.`;
	const frame = generate.topOptions ? 'an attached image or a verified image from this chat' : 'an attached image';
	return `Full path to ${frame} (first frame for generation) or ${editPart}. Omit to generate from scratch.`;
}

export function combinedMediaDescription(mediaKind: 'image' | 'video', generate?: MediaBranchSpec, edit?: MediaBranchSpec): string {
	if (generate && !edit) {
		if (mediaKind === 'image') {
			return generate.source.kind === 'none'
				? `Generate an image from a prompt. Uses ${generate.model}. Omitted options use saved defaults.`
				: `Generate an image from a prompt, optionally guided by source. Uses ${generate.model}. Omitted options use saved defaults.`;
		}
		const sourceHint = generate.source.kind === 'none' ? 'from a prompt (no source media supported)'
			: generate.source.required ? 'from a required image source and prompt'
				: 'from a prompt or an image as the first frame';
		return `Generate a video ${sourceHint}. Uses ${generate.model}. Progress and output appear in the original chat. Never resubmit to check progress.`;
	}
	if (!generate && edit) {
		return mediaKind === 'image'
			? `Edit a single image supplied via source according to the prompt and return a new image. Uses ${edit.model}.`
			: `Edit an existing video supplied via source according to the prompt. Uses ${edit.model}. Progress and output appear in the original chat. Never resubmit to check progress.`;
	}
	if (mediaKind === 'image') {
		return `Generate an image (uses ${generate!.model}), or supply source to edit an image (uses ${edit!.model}). Omitted options use saved defaults.`;
	}
	const genHint = generate!.source.kind === 'none' ? 'from prompt only without source'
		: generate!.source.required ? 'from an image source'
			: 'from prompt or an image as the first frame';
	return `Generate a video ${genHint} (uses ${generate!.model}), or supply a video source to edit (uses ${edit!.model}). Progress and output appear in the original chat. Never resubmit to check progress.`;
}

function buildBranchSchema(branch: MediaBranchSpec): MediaObjectSchema {
	const properties: Record<string, MediaSchema> = { prompt: MEDIA_PROMPT_SCHEMA };
	if (branch.source.kind !== 'none') {
		properties.source = { ...sourceSchema, description: singleBranchSourceDescription(branch) };
	}
	if (branch.topOptions) Object.assign(properties, branch.topOptions);
	const parameters = buildParametersSchema(branch.parameterFields ?? [], branch.requiredParameterKeys ?? []);
	if (parameters) properties.parameters = parameters;
	const required = [
		'prompt',
		...(branch.source.required && branch.source.kind !== 'none' ? ['source'] : []),
		...((branch.requiredParameterKeys?.length ?? 0) > 0 ? ['parameters'] : []),
	];
	return { type: 'object', properties, required, additionalProperties: false };
}

export function buildCombinedModelSchema(
	mediaKind: 'image' | 'video',
	generate?: MediaBranchSpec,
	edit?: MediaBranchSpec,
): MediaObjectSchema {
	if (generate && !edit) return buildBranchSchema(generate);
	if (!generate && edit) return buildBranchSchema(edit);
	const gen = generate!;
	const ed = edit!;
	const properties: Record<string, MediaSchema> = { prompt: MEDIA_PROMPT_SCHEMA };
	if (gen.source.kind !== 'none' || ed.source.kind !== 'none') {
		properties.source = { ...sourceSchema, description: combinedSourceDescription(mediaKind, gen, ed) };
	}
	if (gen.topOptions) {
		for (const [key, schema] of Object.entries(gen.topOptions)) {
			properties[key] = appendNote(schema, 'Generate only. Omit when editing.');
		}
	}
	const parameters = mergeParametersSchema(
		gen.parameterFields ?? [],
		ed.parameterFields ?? [],
		gen.requiredParameterKeys ?? [],
		ed.requiredParameterKeys ?? [],
	);
	if (parameters) properties.parameters = parameters;
	const required = [
		'prompt',
		...(gen.source.required && ed.source.required ? ['source'] : []),
		...((gen.requiredParameterKeys?.length ?? 0) > 0 && (ed.requiredParameterKeys?.length ?? 0) > 0 ? ['parameters'] : []),
	];
	return { type: 'object', properties, required, additionalProperties: false };
}

function isHttpUrl(value: string): boolean {
	return /^https?:\/\//iu.test(value.trim());
}

function isHttpsUrl(value: string): boolean {
	return /^https:\/\//iu.test(value.trim());
}

function resolveMediaBranch(
	raw: Readonly<Record<string, unknown>>,
	mediaKind: 'image' | 'video',
	generate?: MediaBranchSpec,
	edit?: MediaBranchSpec,
	origin?: ToolCallOrigin,
): ResolvedMediaBranch {
	const hasSource = Object.prototype.hasOwnProperty.call(raw, 'source') && raw.source !== undefined;
	const hasLegacyRef = Object.prototype.hasOwnProperty.call(raw, 'referenceImage') && raw.referenceImage !== undefined;
	if (hasLegacyRef && !legacyCall(origin)) {
		throw new ToolError('tool-input-invalid', 'The selected model does not support referenceImage.');
	}
	if (hasSource && hasLegacyRef) {
		throw new ToolError('tool-input-invalid', 'Invalid tool arguments. Supply either source or referenceImage, never both.');
	}
	if (hasSource && (typeof raw.source !== 'string' || !raw.source.trim())) {
		throw new ToolError('tool-input-invalid', 'source must be nonempty text.');
	}
	if (hasLegacyRef && (typeof raw.referenceImage !== 'string' || !raw.referenceImage.trim())) {
		throw new ToolError('tool-input-invalid', 'referenceImage must be nonempty text.');
	}

	if (hasLegacyRef) {
		if (!generate || generate.source.kind !== 'image-file') {
			throw new ToolError('tool-input-invalid', 'The selected model does not support referenceImage.');
		}
		return { branch: generate, source: raw.referenceImage as string };
	}
	if (!hasSource) {
		if (generate && !generate.source.required) return { branch: generate, source: undefined };
		throw new ToolError('tool-input-invalid', 'Attach the source material.');
	}

	const source = raw.source as string;
	const url = isHttpUrl(source);
	if (mediaKind === 'image') {
		const branch = edit ?? (generate && generate.source.kind !== 'none' ? generate : undefined);
		if (!branch) throw new ToolError('tool-input-invalid', 'The selected image model does not accept source material.');
		if (branch.source.kind === 'image-url' && !isHttpsUrl(source)) {
			throw new ToolError('tool-input-invalid', 'Explicitly provide the public HTTPS source URL in this turn.');
		}
		if (branch.source.kind === 'image-file' && url) {
			throw new ToolError('tool-input-invalid', 'This image model requires a local image file.');
		}
		return { branch, source };
	}

	const videoFile = !url && videoMime(source) !== undefined;
	if (url) {
		if (!edit) throw new ToolError('tool-input-invalid', 'No configured video editor supports source URLs.');
		if (edit.source.kind === 'video-file') {
			throw new ToolError('tool-input-invalid', 'This video editor accepts only local video files attached this turn.');
		}
		if (!isHttpsUrl(source)) throw new ToolError('tool-input-invalid', 'Explicitly provide the public HTTPS source URL in this turn.');
		return { branch: edit, source };
	}
	if (videoFile) {
		if (!edit) throw new ToolError('tool-input-invalid', 'No configured video editor accepts video input.');
		if (edit.source.kind === 'video-url') {
			throw new ToolError('tool-input-invalid', 'This video editor requires a public HTTPS video URL and rejects local files.');
		}
		return { branch: edit, source };
	}
	if (generate) {
		if (generate.source.kind !== 'image-file') {
			throw new ToolError('tool-input-invalid', 'This video generator does not accept source material.');
		}
		return { branch: generate, source };
	}
	throw new ToolError('tool-input-invalid', edit!.source.kind === 'video-url'
		? 'This video editor requires a public HTTPS video URL.'
		: 'This video editor accepts only video files.');
}

/** 只选择一次分支。分支键由宿主生成，外部传入的同名键仍是待校验的业务字段。 */
export function mediaBranchInput(mediaKind: 'image' | 'video', generate?: MediaBranchSpec, edit?: MediaBranchSpec) {
	const properties = {
		generate: generate ? buildBranchSchema(generate) : false,
		edit: edit ? buildBranchSchema(edit) : false,
	} as const;
	return {
		inputSchema: { type: 'object', properties, minProperties: 1, maxProperties: 1, additionalProperties: false } as const,
		adaptLegacyInput(raw: Readonly<Record<string, unknown>>, _fields: readonly string[], origin?: ToolCallOrigin) {
			const { branch, source } = resolveMediaBranch(raw, mediaKind, generate, edit, origin);
			const schema = properties[branch.role];
			if (!schema) throw new ToolError('tool-input-invalid', 'Operation unsupported by this model.');
			const input = legacyCall(origin) ? omitUnsetOptions(raw, [...Object.keys(schema.properties), 'referenceImage']) : { ...raw };
			delete input.referenceImage;
			if (source !== undefined) input.source = source;
			if (typeof input.prompt === 'string') input.prompt = input.prompt.trim();
			if (legacyCall(origin) && isPlainObject(input.parameters) && branch.parameterFields) {
				input.parameters = omitUnsetOptions(input.parameters, branch.parameterFields.map(field => field.key));
			}
			branch.adapt?.(input);
			return { [branch.role]: input };
		},
		fieldError(_field: string, _property: unknown, rules: readonly string[]) {
			if (rules.some(rule => rule.endsWith('/additionalProperties'))) return 'Unsupported parameters for this model and operation. Check generation and editing options.';
			if (rules.some(rule => rule.endsWith('/required'))) return 'Supply the prompt and required model parameters.';
			return 'Invalid media parameter value. Check allowed ranges for this operation.';
		},
	};
}
