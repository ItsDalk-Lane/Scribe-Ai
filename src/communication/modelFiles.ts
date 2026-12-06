export const DEEPSEEK_FILE_ORIGIN = 'https://api.deepseek.com';
export const FILE_PARSING_MODEL = { providerId: 'deepseek', model: 'deepseek-flash' } as const;
export const DEEPSEEK_FILE_CONNECTION = { api: 'openai-completions', baseUrl: DEEPSEEK_FILE_ORIGIN, source: 'configured' } as const;
const fileIdPattern = /^file-api-[a-z0-9_-]+$/iu;

/** 在独立解析请求的用户消息前插入 file_id 内容块。 */
export function applyModelFileRef(payload: unknown, fileId: string): unknown {
	if (!fileIdPattern.test(fileId)) throw new Error('文件解析返回了无效的 file_id。');
	const fields = payload as { messages?: MessageParts[] };
	const message = fields.messages?.find(({ role }) => role === 'user');
	if (!message) throw new Error('无法定位发送文件的用户消息。');
	const content = message.content;
	const parts = typeof content === 'string'
		? [{ type: 'text', text: content }]
		: Array.isArray(content) ? content : undefined;
	if (!parts) throw new Error('无法定位发送文件的用户消息。');
	message.content = [{ type: 'file', file_id: fileId }, ...parts];
	return fields;
}

interface MessageParts {
	role: string;
	content: string | Array<{ type?: string; text?: string } & Record<string, unknown>>;
}
