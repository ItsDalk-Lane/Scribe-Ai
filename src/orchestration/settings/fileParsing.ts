import { createHash } from 'node:crypto';
import { parseCredential } from '../../communication/credentials';
import { DEEPSEEK_FILE_CONNECTION, FILE_PARSING_MODEL } from '../../communication/modelFiles';
import type { QueuedModelDestination, ScribeSettings } from '../../types';

/** 按密钥槽位直取；插件凭据库按服务商 ID 寻址，文件解析用显式槽位读取。 */
export type FileParsingSecretReader = (secretId: string) => Promise<{ type: string; key?: string } | undefined>;

export function fileParsingCredentialId(settings: ScribeSettings): string | undefined {
	const linked = settings.fileParsing?.credentialId;
	if (linked !== undefined) return linked ?? undefined;
	return settings.communication.credentialIds.deepseek;
}

export async function fileParsingKey(settings: ScribeSettings, readSecret: FileParsingSecretReader,
	signal?: AbortSignal): Promise<string | undefined> {
	const ref = fileParsingCredentialId(settings);
	if (!ref) return undefined;
	signal?.throwIfAborted();
	const credential = await readSecret(ref);
	return credential?.type === 'api_key' && credential.key ? credential.key : undefined;
}

export function isFileParsingConfigured(settings: ScribeSettings, storage: { getSecret(id: string): string | null }): boolean {
	const ref = fileParsingCredentialId(settings);
	if (!ref) return false;
	try {
		const credential = parseCredential(storage.getSecret(ref));
		return credential?.type === 'api_key' && Boolean(credential.key);
	} catch {
		return false;
	}
}

/** 端点固定，排队指纹覆盖实际发送地址与所用密钥槽位。 */
export function fileParsingDestination(settings: ScribeSettings): QueuedModelDestination {
	const { baseUrl, api } = DEEPSEEK_FILE_CONNECTION;
	return {
		...FILE_PARSING_MODEL, baseUrl, api,
		fingerprint: createHash('sha256').update(baseUrl + '|' + (fileParsingCredentialId(settings) ?? '')).digest('hex'),
	};
}
