import type { ModelService, ScribeSettings } from '../../types';
import { embeddingRoute, embeddingTemplate, type EmbeddingInput } from '../../communication/embeddings';
import { embeddingProfile } from '../../communication/embeddingProfiles';
import { embeddingPolicy, permitsIndexing } from '../../communication/embeddingPolicy';
import { configuredModelType } from '../settings/mediaSettings';
import { BuiltinEncoder, builtinIdentity } from './builtin';
import { EmbeddingBudget } from './embeddingBudget';
import { digest } from './sources';

export type EmbeddingRef = { providerId: string; model: string };
export const builtinRef: EmbeddingRef = { providerId: '', model: 'BGE-small-zh-v1.5' };
export const sameRef = (a: EmbeddingRef, b: EmbeddingRef) => a.providerId === b.providerId && a.model === b.model;
export interface ModelAccess { settings: ScribeSettings; models: ModelService }

type Job = {
	query: boolean;
	start: () => Promise<void>;
};
type Options = Pick<EmbeddingInput, 'signal' | 'query' | 'dimensions' | 'onUsage' | 'onDispatch'> & {
	/** Revalidate the caller's own source scope immediately before network dispatch. */
	authorize: (target: EmbeddingTarget) => void;
	background?: boolean;
};
export type EmbeddingTarget = EmbeddingRef & {
	/** Changes with the receiver, credential slot or resource. Never contains the credential itself. */
	identity: string;
	/** Only the vector space and preprocessing contract, independent of batching and authorization. */
	space: string;
	local: boolean;
	endpoint: string;
	dimensions?: number;
	batch: number;
	label: string;
	restricted: boolean;
	inputLimit?: number;
	totalLimit?: number;
};

export function embeddingTarget(access: ModelAccess, ref: EmbeddingRef): EmbeddingTarget | undefined {
	if (sameRef(ref, builtinRef)) return { ...builtinRef, label: ref.model, identity: builtinIdentity, space: builtinIdentity,
		endpoint: '', local: true, dimensions: 512, batch: 8, restricted: false, inputLimit: 512 };
	const { settings, models } = access;
	const { providerId, model } = ref;
	if (!providerId || settings.disabledProviderIds.includes(providerId) || !Object.prototype.hasOwnProperty.call(settings.providerModels, providerId)
		|| !settings.providerModels[providerId]?.includes(model)) return;
	const type = models.modelType?.(providerId, model) ?? configuredModelType(settings, providerId, model);
	if (type !== 'embedding') return;
	const options = settings.modelOverrides[providerId]?.[model]?.embedding;
	const connection = models.modelConnection(providerId, model);
	const route = embeddingRoute(providerId, model, connection, options);
	if (!route) return;
	const profile = embeddingProfile(providerId, model, connection.baseUrl);
	const recipient = [providerId, model, route.api, route.endpoint, options?.deployment, route.gatewayId];
	const identity = digest(JSON.stringify([...recipient, settings.communication.credentialIds[providerId]]));
	const dimensions = options?.dimensions ?? profile.defaultDimensions;
	const space = digest(JSON.stringify([...recipient, dimensions, 'template-v2/l2-f32']));
	const label = (settings.communication.providerNames?.[providerId] || settings.customProviders?.[providerId]?.label || providerId) + ' · ' + model;
	return { providerId, model, label, local: route.local, endpoint: route.endpoint, identity, space, dimensions,
		batch: Math.min(profile.batchLimit, options?.batchSize ?? 8), inputLimit: profile.inputLimit, totalLimit: profile.totalLimit,
		restricted: (providerId === 'opencode-go' && !!options?.deployment) || !permitsIndexing(embeddingPolicy(providerId, model, route.endpoint,
			Object.prototype.hasOwnProperty.call(settings.customProviders ?? {}, providerId))) };
}

/** Shared inference, independent of vaults, conversation history, search or any future caller. */
export class EmbeddingService {
	readonly builtin: BuiltinEncoder;
	readonly budget: EmbeddingBudget;
	private readonly queues = new Map<string, Job[]>();
	private readonly active = new Set<string>();
	private readonly controller = new AbortController();

	constructor(root: string, private access: () => ModelAccess, scope?: string) {
		this.budget = new EmbeddingBudget(() => this.access().settings.embeddingLimits, scope ? { root, scope } : undefined);
		this.builtin = new BuiltinEncoder(root);
	}

	account(providerId: string) {
		return this.access().settings.communication.credentialIds[providerId] || providerId;
	}

	target(ref: EmbeddingRef) {
		return embeddingTarget(this.access(), ref);
	}

	options() {
		const { settings, models } = this.access();
		const names = new Map(models.providers().map(p => [p.id, p.label]));
		return [this.target(builtinRef)!, ...Object.entries(settings.providerModels).flatMap(([providerId, entries]) => entries.flatMap(model => {
			const target = this.target({ providerId, model });
			if (!target) return [];
			const label = settings.communication.providerNames?.[providerId] || names.get(providerId) || providerId;
			return [{ ...target, label: label + ' · ' + model }];
		}))];
	}

	private async pump(account: string) {
		if (this.active.has(account)) return;
		this.active.add(account);
		const queue = this.queues.get(account)!;
		try {
			while (queue.length) await queue.shift()!.start();
		} finally {
			this.active.delete(account);
			this.queues.delete(account);
		}
	}

	async embed(ref: EmbeddingRef, input: string[], options: Options) {
		const { query, authorize, dimensions, onUsage } = options;
		const background = !query || options.background;
		const target = this.target(ref);
		if (!target || (background && target.restricted)) throw new Error('Embedding model unavailable.');
		if (!input.length || input.some(s => !s.trim())) throw new Error('Empty embedding input.');
		const signal = AbortSignal.any([options.signal, this.controller.signal]);
		const check = (endpoint?: string) => {
			signal.throwIfAborted();
			const current = this.target(ref);
			if (!current || target.identity !== current.identity || target.space !== current.space ||
				(background && current.restricted) || (endpoint && endpoint !== current.endpoint)) throw new Error('Embedding destination changed.');
			authorize(current);
		};
		check();
		const { providerId, model } = ref;
		const account = this.account(providerId);
		const infer = async (text: string[]) => {
			check();
			let vectors: Float32Array[];
			if (sameRef(ref, builtinRef)) {
				const start = Date.now();
				vectors = await this.builtin.embed(text.map(s => embeddingTemplate(model, query, s)), signal, query);
				onUsage?.({ count: text.length, duration: Date.now() - start });
			} else {
				const { models } = this.access();
				if (!models.embed) throw new Error('Embedding service unavailable.');
				vectors = await models.embed({ providerId, model, input: text, query, signal, dimensions,
					authorize: check, onUsage, onDispatch: options.onDispatch, control: this.budget.control(account) });
			}
			check();
			const expected = dimensions ?? target.dimensions ?? vectors[0]?.length;
			if (vectors.length !== text.length || !expected || vectors.some(v => v.length !== expected)) throw new Error('Invalid embedding batch.');
			return vectors;
		};
		const output: Float32Array[] = [];
		for (let i = 0; i < input.length; i += target.batch) {
			const batch = input.slice(i, i + target.batch);
			const rows = await new Promise<Float32Array[]>((resolve, reject) => {
				const queue = this.queues.get(account) ?? [];
				const abort = () => {
					const at = queue.indexOf(job);
					if (at >= 0) queue.splice(at, 1);
					reject(new Error('Embedding cancelled.'));
				};
				const job: Job = { query, start: async () => {
					try { resolve(await infer(batch)); }
					catch (error) { reject(error instanceof Error ? error : new Error('Embedding failed.')); }
					finally { signal.removeEventListener('abort', abort); }
				} };
				if (signal.aborted) { abort(); return; }
				signal.addEventListener('abort', abort, { once: true });
				const next = query ? queue.findIndex(item => !item.query) : -1;
				queue.splice(next < 0 ? queue.length : next, 0, job);
				this.queues.set(account, queue);
				void this.pump(account);
			});
			if (output.length && output[0]!.length !== rows[0]!.length) throw new Error('Embedding dimensions changed.');
			output.push(...rows);
		}
		return output;
	}

	dispose() { this.controller.abort(); this.builtin.reset(); }
}
