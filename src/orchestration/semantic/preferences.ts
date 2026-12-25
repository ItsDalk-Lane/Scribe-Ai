import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import type { ScribeSettings } from '../../types';
import { ensurePrivateStoredDirectory, readStoredJson, writeStoredJson } from '../storage/jsonFile';
import type { LocalState } from '../storage/localState';
import { builtinRef, type EmbeddingRef, type EmbeddingService } from './backend';
import type { Corpus } from './engine';
import { digest } from './sources';
import { openCache } from './storage';

export interface SourcePreferences {
	enabled: boolean;
	model: EmbeddingRef;
	consent: string;
	exclude: string[];
	archived: boolean;
	excludedMessages: string[];
	deleted: string[];
}
export type Preferences = Record<Corpus, SourcePreferences> & { version: 2; historyRevision?: number };
export const corpora = ['notes', 'chats'] as const;
export const stringList = (raw: unknown): string[] => Array.isArray(raw)
	? [...new Set(raw.filter((s): s is string => typeof s === 'string' && Boolean(s)))] : [];

function sourcePreferences(value?: Partial<SourcePreferences>): SourcePreferences {
	const model = value?.model;
	return {
		enabled: value?.enabled === true,
		model: model && typeof model.model === 'string' && typeof model.providerId === 'string'
			? { providerId: model.providerId, model: model.model } : builtinRef,
		consent: typeof value?.consent === 'string' ? value.consent : '',
		exclude: stringList(value?.exclude),
		archived: value?.archived === true, excludedMessages: stringList(value?.excludedMessages), deleted: stringList(value?.deleted),
	};
}

export function restorePreferences(raw: unknown): Preferences {
	const saved = raw as Partial<Preferences> | undefined;
	const chats = sourcePreferences(saved?.chats);
	if (raw && typeof raw === 'object' && !('version' in raw) && 'forgotten' in raw) {
		chats.exclude = stringList(raw.forgotten);
	}
	const revision = saved?.historyRevision;
	return { version: 2, notes: sourcePreferences(saved?.notes), chats,
		...(revision && Number.isSafeInteger(revision) && revision > 0 ? { historyRevision: revision } : {}) };
}

/** Authorization is tied to one receiver and one data source. Narrower scopes are handled by the caller. */
export function sourceConsent(source: Corpus, prefs: SourcePreferences, embeddings: EmbeddingService) {
	const target = embeddings.target(prefs.model);
	return target && !target.restricted ? digest(JSON.stringify([target.identity, source, [...prefs.exclude].sort(),
		[...prefs.excludedMessages].sort()])) : '';
}

/** 只有启用、换模型或点“确认授权”才算同意接收方；扩大范围仅在接收方已确认时顺延。 */
export function grantsConsent(change: Partial<SourcePreferences>, widened: boolean, forced: boolean, authorized: boolean) {
	return Boolean(forced || change.enabled || change.model || (widened && authorized));
}

interface Legacy {
	backend?: string; notes?: boolean; chats?: boolean; model?: string; port?: number;
	providerId?: string; providerModel?: string; exclude?: string[]; forgotten?: string[];
}

export function migrateLocalModel(settings: ScribeSettings, old: Legacy) {
	const model = old.model?.trim() || 'text-embedding-bge-small-zh-v1.5';
	const port = old.port ?? 1234;
	if (!Number.isInteger(port) || port < 1 || port > 65535 || model.length > 200 || ['__proto__', 'constructor', 'prototype'].includes(model)) {
		throw new Error('Invalid prior local model.');
	}
	const baseUrl = `http://127.0.0.1:${port}/v1`;
	const protocol = 'openai-completions';
	const exact = Object.entries(settings.customProviders).filter(([id, p]) => {
		const existing = settings.modelOverrides[id]?.[model];
		return (settings.communication.baseUrls[id] || p.baseUrl).replace(/\/+$/u, '') === baseUrl
			&& (settings.communication.protocols[id] || p.protocol) === protocol && !settings.communication.credentialIds[id]
			&& !settings.disabledProviderIds.includes(id) && (!existing || (existing.type === 'embedding'
				&& !existing.baseUrl && !existing.protocol && !existing.embedding?.dimensions && !existing.embedding?.deployment))
			&& (!settings.providerModels[id]?.includes(model) || existing?.type === 'embedding');
	});
	let providerId = exact.find(([id]) => settings.providerModels[id]?.includes(model))?.[0] ?? (exact.length === 1 ? exact[0]![0] : undefined);
	// Repeating an incomplete migration must not silently grant consent for its generated connection.
	const key = 'local-' + digest(JSON.stringify([baseUrl, model])).slice(0, 24);
	const pending = !providerId || providerId === key || providerId.startsWith(key + '-');
	if (!providerId) {
		providerId = key;
		let i = 0;
		while (settings.customProviders[providerId] || settings.providerModels[providerId] || settings.communication.credentialIds[providerId]) {
			providerId = key + '-' + (++i);
		}
		settings.customProviders[providerId] = { label: 'LM Studio', baseUrl, protocol };
	}
	const models = settings.providerModels[providerId] ??= [];
	const changed = !models.includes(model);
	if (changed) models.push(model);
	const overrides = settings.modelOverrides[providerId] ??= {};
	overrides[model] = { ...overrides[model], type: 'embedding' };
	return { ref: { providerId, model }, changed, pending };
}

export async function migratePreferences(root: string, local: LocalState, settings: ScribeSettings, embeddings: EmbeddingService,
	saveModels: () => Promise<void>, retired = false) {
	const raw = local.retrievalPreferences?.();
	const prefs = restorePreferences(raw);
	if (!raw || typeof raw !== 'object' || 'version' in raw) return prefs;
	const old = raw as Legacy;
	// 两种旧索引均已停用时，沿用排除范围即可，绝不为旧历史检索导入模型或授予发送权限。
	if (retired) {
		prefs.notes.exclude = stringList(old.exclude);
		prefs.chats.exclude = stringList(old.forgotten);
		await local.saveRetrievalPreferences(prefs);
		return prefs;
	}
	const dir = await openCache(root, local.memoryScope);
	await ensurePrivateStoredDirectory(dir);
	const checkpoint = join(dir, 'before-v2.json');
	if (!await readStoredJson(checkpoint)) {
		const manifest = async (key: Corpus) => {
			await ensurePrivateStoredDirectory(join(dir, key));
			return (await readdir(join(dir, key))).filter(f => /^[a-f0-9]{64}\.json$/u.test(f));
		};
		await writeStoredJson(checkpoint, { preferences: old, notes: await manifest('notes'), chats: await manifest('chats') });
	}
	let ref = builtinRef;
	let permitted = true;
	if (old.backend === 'provider') {
		ref = { providerId: old.providerId ?? '', model: old.providerModel ?? '' };
		permitted = false;
	} else if (old.backend === 'lmstudio' || (!old.backend && old.model && (old.notes || old.chats))) {
		const migrated = migrateLocalModel(settings, old);
		ref = migrated.ref;
		// A failed settings write may already have mutated the in-memory provider list.
		// Persist the dependency before committing the reference, even on retry.
		await saveModels();
		permitted = !migrated.pending && !!embeddings.target(ref)?.local;
	}
	for (const source of corpora) {
		const config = prefs[source];
		config.enabled = old[source] === true;
		config.model = { ...ref };
		config.exclude = stringList(source === 'notes' ? old.exclude : old.forgotten);
		if (permitted && config.enabled) config.consent = sourceConsent(source, config, embeddings);
	}
	await local.saveRetrievalPreferences(prefs);
	return prefs;
}

/** The only legacy vector cache we can prove equivalent without a network request. */
export function compatibleLegacySpace(ref: EmbeddingRef, embeddings: EmbeddingService) {
	const target = embeddings.target(ref);
	if (!target?.local || !ref.providerId || ref.model !== 'text-embedding-bge-small-zh-v1.5') return;
	const url = new URL(target.endpoint);
	if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.pathname !== '/v1/embeddings') return;
	return JSON.stringify([Number(url.port || 80), ref.model, 'v1']);
}
