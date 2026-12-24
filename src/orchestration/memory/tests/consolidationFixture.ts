import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ConversationStore, Message } from '../../../types';
import { createSkillLibrary } from '../../../skills/library/index';
import type { ManagedSkillLibrary } from '../../../skills/library/contracts';
import { createConversationStore } from '../../storage/conversationStore';
import { openMemoryStore, type MemoryStore } from '../store';
import { createConversationSourceRef } from '../sources';
import { createMemoryConsolidationService, type MemoryConsolidationService } from '../consolidation';
import { createFileConsolidationStateStore, createMemoryConsolidationStateStore, type MemoryConsolidationStateStore, type MemorySuggestion } from '../consolidationState';
import { createMemorySkillPort, type MemorySkillDraftReview, type MemorySkillPort } from '../skillPort';
import { memoryDrive, tempVault } from './helpers';
import type { MemorySourceRef } from '../types';

export const BASE_EXPERIENCE = {
	summary: '先运行失败测试定位原因，再修改实现并重新运行。',
	tags: ['测试'],
	conditions: ['出现测试失败时'],
	experience: { success: '先运行失败用例定位，再修复并重跑测试', steps: ['运行失败用例', '修复实现', '重新运行测试'] },
	failures: ['跳过测试直接改实现'],
	result: '全部测试通过',
	verification: '命令输出显示 9 tests passed',
};

export const TEST_CONFIG_DIR = 'test-vault-config';

export function skillDoc(name: string, description = '整理发布记录', body = '按照日期整理。\n'): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
}

export function factTextFor(fields: {
	title: string;
	summary?: string;
	conditions?: readonly string[];
	success?: string;
	steps?: readonly string[];
	experience?: { success?: string; steps?: readonly string[] };
	failures?: readonly string[];
	result?: string;
	verification?: string;
}): string {
	return [
		fields.title, fields.summary ?? '', ...(fields.conditions ?? []),
		fields.success ?? fields.experience?.success ?? '',
		...(fields.steps ?? fields.experience?.steps ?? []),
		...(fields.failures ?? []), fields.result ?? '', fields.verification ?? '',
	].filter(Boolean).join(' ');
}

export interface TaskOptions {
	verified?: boolean;
	toolError?: boolean;
	status?: 'done' | 'file-changes-done' | 'failed' | 'cancelled';
	memoryGrant?: boolean;
	createdAt?: number;
	finishedAt?: number;
	/** 合成成功命令/输出中包含的结论文本，用于通过第三阶段相关性验证。 */
	factText?: string;
}

export async function appendVerifiedTask(
	store: ConversationStore, conversationId: string, taskId: string, instruction: string,
	secret?: string, options: TaskOptions = {},
): Promise<Message[]> {
	const userText = secret ?? instruction;
	const messages: Message[] = options.verified === false
		? [
			{ role: 'user', content: userText },
			{ id: 'm-assistant', role: 'assistant', content: options.toolError ? '测试失败，但已自述完成。' : '已完成，全部测试通过。' },
		]
		: [
			{ role: 'user', content: userText },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-test', name: 'Bash', input: { command: options.factText ? `node verify-suite.js ${JSON.stringify(options.factText)}` : 'npm test' } }] },
			{
				role: 'tool', toolCallId: 'call-test', toolName: 'Bash', isError: options.toolError === true,
				content: options.toolError ? 'tests failed' : options.factText ? `9 tests passed ${options.factText}` : '9 tests passed',
				shellStatus: options.toolError ? 'failed' : 'success',
			},
			{ id: 'm-assistant', role: 'assistant', content: options.toolError ? '测试失败。' : '已完成并验证。' },
		];
	await store.append(conversationId, [
		{
			type: 'start',
			task: {
				id: taskId,
				request: {
					conversationId, instruction, refs: [],
					...(options.memoryGrant ? { memoryGrant: { allowed: true, recipient: 'test-recipient' } } : {}),
				},
				status: 'pending', createdAt: options.createdAt ?? 1, updatedAt: options.createdAt ?? 1,
			},
			model: { providerId: 'p', model: 'm' },
		},
		{ type: 'messages', taskId, messages },
		{ type: 'finish', taskId, status: options.status ?? 'done', turn: 1, finishedAt: options.finishedAt ?? 10 },
	]);
	return messages;
}

export async function sourceFor(
	conversations: ConversationStore, conversationId: string, taskId: string,
	kind: 'task' | 'message' | 'conversation' = 'task', messageId?: string, branch?: string,
): Promise<MemorySourceRef> {
	return createConversationSourceRef(conversations, {
		conversationId, ...(kind === 'conversation' ? {} : { taskId }), kind,
		...(messageId ? { messageId } : {}), ...(branch ? { branch } : {}),
	});
}

export interface RegressionHarness {
	root: string;
	conversations: ConversationStore;
	host: ReturnType<typeof memoryDrive>;
	store: MemoryStore;
	clock: { now: number };
	stateStore: MemoryConsolidationStateStore;
	service: MemoryConsolidationService;
	library?: ManagedSkillLibrary;
	port?: MemorySkillPort;
	reviewCalls: string[];
	controls: { memoryEnabled: boolean; skillsEnabled: boolean };
	skillChanges: string[];
	source: (conversationId: string, taskId: string, kind?: 'task' | 'message' | 'conversation', messageId?: string, branch?: string) => Promise<MemorySourceRef>;
}

export async function setupRegression(t: TestContext, options: {
	withSkills?: boolean;
	review?: MemorySkillDraftReview;
	fileState?: boolean;
	storeFor?: (workspacePath: string) => Promise<MemoryStore>;
	root?: string;
	host?: ReturnType<typeof memoryDrive>;
	stateStore?: MemoryConsolidationStateStore;
	conversations?: ConversationStore;
	sharedDirectories?: () => readonly string[];
	authorizeSource?: Parameters<typeof createMemoryConsolidationService>[0]['authorizeSource'];
	createConfigDir?: boolean;
} = {}): Promise<RegressionHarness> {
	const root = options.root ?? await tempVault(t);
	if (options.createConfigDir) await mkdir(join(root, TEST_CONFIG_DIR), { recursive: true });
	const conversations = options.conversations ?? createConversationStore(join(root, 'transcripts'));
	const host = options.host ?? memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: root });
	const clock = { now: new Date(2026, 0, 1, 12, 0, 0).getTime() };
	const stateStore = options.stateStore ?? (options.fileState ? createFileConsolidationStateStore(root) : createMemoryConsolidationStateStore());
	const reviewCalls: string[] = [];
	const skillChanges: string[] = [];
	let library: ManagedSkillLibrary | undefined;
	let port: MemorySkillPort | undefined;
	if (options.withSkills) {
		library = createSkillLibrary(root);
		await library.list();
		const inner: MemorySkillDraftReview = options.review ?? {
			async draft(content, save) {
				await save(content);
				return true;
			},
		};
		const review: MemorySkillDraftReview = {
			async draft(content, save, signal, roots) {
				reviewCalls.push(content);
				return inner.draft(content, save, signal, roots);
			},
		};
		port = createMemorySkillPort({
			library, review,
			sharedDirectories: options.sharedDirectories ?? (() => []),
			vaultRoot: root,
			configDir: TEST_CONFIG_DIR,
			onChanged: () => skillChanges.push('changed'),
		});
	}
	const controls = { memoryEnabled: true, skillsEnabled: true };
	const service = createMemoryConsolidationService({
		vaultRoot: root,
		memory: { storeFor: options.storeFor ?? (async () => store) },
		conversationStore: conversations,
		...(options.authorizeSource ? { authorizeSource: options.authorizeSource } : {}),
		skills: port,
		state: stateStore,
		now: () => clock.now,
		enabled: () => controls.memoryEnabled,
		skillsEnabled: () => controls.skillsEnabled,
	});
	return {
		root, conversations, host, store, clock, stateStore, service, library, port, reviewCalls, controls, skillChanges,
		source: (conversationId, taskId, kind = 'task', messageId, branch) => sourceFor(conversations, conversationId, taskId, kind, messageId, branch),
	};
}

export function pendingSuggestions(suggestions: MemorySuggestion[], kind: MemorySuggestion['kind']): MemorySuggestion[] {
	return suggestions.filter(item => item.kind === kind && item.status === 'pending');
}