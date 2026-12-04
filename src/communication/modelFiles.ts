import type { ModelConnection } from '../types';

export type FileReferenceFormat = 'chat' | 'responses';

export const DEEPSEEK_FILE_ORIGIN = 'https://api.deepseek.com';
export const FILE_PARSING_MODEL = { providerId: 'deepseek', model: 'deepseek-flash' } as const;
export const DEEPSEEK_FILE_CONNECTION = { api: 'openai-completions', baseUrl: DEEPSEEK_FILE_ORIGIN, source: 'configured' } as const;
const fileIdPattern = /^file-api-[a-z0-9_-]+$/iu;

/** DeepSeek Files API 的 file_id 只能由 DeepSeek 官方地址和文档支持的协议消费。 */
export function fileReferenceFormat(connection: ModelConnection): FileReferenceFormat | undefined {
	const { api, baseUrl, issue } = connection;
	if (issue) return undefined;
	const url = URL.parse(baseUrl);
	if (!url || url.protocol !== 'https:' || url.origin !== DEEPSEEK_FILE_ORIGIN || url.username || url.password || url.search || url.hash) return undefined;
	const path = url.pathname.replace(/\/+$/u, '');
	if (path !== '' && path !== '/v1') return undefined;
	if (api === 'openai-completions') return 'chat';
	if (api === 'openai-responses') return 'responses';
	return undefined;
}

/** 在独立解析请求的用户消息前插入 file_id 内容块。 */
export function applyModelFileRef(payload: unknown, format: FileReferenceFormat, fileId: string): unknown {
	if (!fileIdPattern.test(fileId)) throw new Error('文件解析返回了无效的 file_id。');
	const fields = payload as { messages?: MessageParts[]; input?: MessageParts[] };
	const messages = format === 'chat' ? fields.messages : fields.input;
	const message = messages?.find(({ role }) => role === 'user');
	if (!message) throw new Error('无法定位发送文件的用户消息。');
	const block = format === 'chat'
		? { type: 'file', file_id: fileId }
		: { type: 'input_file', file_id: fileId };
	const textType = format === 'chat' ? 'text' : 'input_text';
	const content = message.content;
	const parts = typeof content === 'string'
		? [{ type: textType, text: content }]
		: Array.isArray(content) ? content.map((part) => part.type === 'text' || part.type === 'input_text'
			? { ...part, type: textType } : part) : undefined;
	if (!parts) throw new Error('无法定位发送文件的用户消息。');
	message.content = [block, ...parts];
	return fields;
}

interface MessageParts {
	role: string;
	content: string | Array<{ type?: string; text?: string } & Record<string, unknown>>;
}
