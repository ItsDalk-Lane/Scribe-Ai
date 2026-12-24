import type {
	AuthOperationOptions,
	Credential,
	CredentialInfo,
} from '@earendil-works/pi-ai';
import { embeddingResources } from './embeddingConnection';
import type { App } from 'obsidian';
import type { CommunicationSettings, CredentialStore } from '../types';

const SECRET_PREFIX = 'scribe-ai-';
const pendingByStorage = new WeakMap<App['secretStorage'], Map<string, Promise<void>>>();

export function credentialIdForProvider(providerId: string): string {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(providerId)) {
		throw new Error(`Invalid provider ID for SecretStorage: ${providerId}`);
	}
	return `${SECRET_PREFIX}${providerId}`;
}

/** 只认插件登录时自建的槽位，用户自己命名的条目永远不动。 */
export function isOAuthCredentialId(id: string): boolean {
	return /^scribe-ai-[a-z0-9-]+-oauth-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u.test(id);
}

export interface SecretEntries {
	getSecret(id: string): string | null | undefined;
	setSecret(id: string, value: string): void;
	deleteSecret?(id: string): boolean;
}

/** 宿主的 deleteSecret 未写进公开类型：能删就真删，否则退回清空值，至少不留下凭据。 */
export function removeSecret(storage: SecretEntries, id: string): void {
	if (storage.deleteSecret) storage.deleteSecret(id);
	else if (storage.getSecret(id)) storage.setSecret(id, '');
}

export function parseCredential(secret: string | null): Credential | undefined {
	if (!secret) return undefined;
	if (!secret.trimStart().startsWith('{')) return { type: 'api_key', key: secret };
	const value = JSON.parse(secret) as Partial<Credential>;
	if (value.type === 'api_key') {
		return { ...value, type: 'api_key' };
	}
	if (value.type === 'oauth'
		&& typeof value.refresh === 'string'
		&& typeof value.access === 'string'
		&& typeof value.expires === 'number') {
		return {
			...value,
			type: 'oauth',
			refresh: value.refresh,
			access: value.access,
			expires: value.expires,
		};
	}
	throw new Error('Invalid credential in Obsidian SecretStorage');
}

function serializeCredential(credential: Credential): string {
	if (credential.type === 'api_key' && !credential.env) return credential.key ?? '';
	return JSON.stringify(credential);
}

export function createCredentialStore(
	app: App,
	settings: CommunicationSettings,
): CredentialStore {
	// 部分宿主替身没有密钥库；独立服务的按槽位读取仍可用，链式写入退化为进程内共享。
	const storageKey: object = app.secretStorage ?? app;
	const chains = pendingByStorage.get(storageKey as App['secretStorage']) ?? new Map<string, Promise<void>>();
	pendingByStorage.set(storageKey as App['secretStorage'], chains);
	// 槽位名称只用于创建，不能用来推断当前服务商有权读取旧密钥。
	const secretId = (providerId: string) => Object.prototype.hasOwnProperty.call(settings.credentialIds, providerId)
		? settings.credentialIds[providerId]
		: undefined;
	const read = (id: string | undefined) => id ? parseCredential(app.secretStorage?.getSecret(id) ?? null) : undefined;
	const checkSignal = (options?: AuthOperationOptions) => options?.signal?.throwIfAborted();
	const enqueue = <T>(id: string, task: () => Promise<T>): Promise<T> => {
		const previous = chains.get(id) ?? Promise.resolve();
		const result = previous.catch(() => {}).then(task);
		const settled = result.then(() => undefined, () => undefined);
		chains.set(id, settled);
		void settled.then(() => { if (chains.get(id) === settled) chains.delete(id); });
		return result;
	};

	return {
		embeddingResources(providerId) {
			try {
				const credential = read(secretId(providerId));
				return embeddingResources(providerId, credential?.type === 'api_key' ? credential.env : undefined);
			} catch { return {}; }
		},
		async read(providerId, options) {
			checkSignal(options);
			return read(secretId(providerId));
		},
		async readSecret(secretId, options) {
			checkSignal(options);
			return read(secretId);
		},
		async list(options) {
			checkSignal(options);
			const result: CredentialInfo[] = [];
			for (const [providerId, id] of Object.entries(settings.credentialIds)) {
				const credential = read(id);
				if (credential) result.push({ providerId, type: credential.type });
			}
			return result;
		},
		modify(providerId, fn, options) {
			const id = secretId(providerId);
			if (!id) return Promise.reject(new Error('Credential link is missing or changed'));
			return enqueue(id, async () => {
				checkSignal(options);
				if (id !== secretId(providerId)) throw new Error('Credential link is missing or changed');
				const current = read(id);
				const next = await fn(current);
				checkSignal(options);
				if (next && next !== current) {
					if (id !== secretId(providerId)) throw new Error('Credential link is missing or changed');
					app.secretStorage.setSecret(id, serializeCredential(next));
				}
				return next;
			});
		},
		delete(providerId, options) {
			const id = secretId(providerId);
			if (!id) return Promise.resolve();
			return enqueue(id, async () => {
				checkSignal(options);
				if (id !== secretId(providerId)) throw new Error('Credential link is missing or changed');
				app.secretStorage.setSecret(id, '');
			});
		},
	};
}
