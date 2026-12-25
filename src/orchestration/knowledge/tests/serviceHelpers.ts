import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as nodeSetTimeout } from 'node:timers';
import type { EmbeddingRef } from '../../semantic/backend';
import {
	openKnowledgeService,
	tokenizeSearchText,
	type KnowledgeCompletionRequest,
	type KnowledgeEmbeddingBindingInfo,
	type KnowledgeEmbeddingRequest,
	type KnowledgeGateway,
	type KnowledgeModelChoice,
	type KnowledgeReceiverBindingInfo,
	type KnowledgeService,
	type KnowledgeServiceOptions,
	type KnowledgeVaultFile,
	type KnowledgeVaultLike,
} from '../index';
import { tempDir } from './helpers';

export const TEST_PROVIDER = 'test-provider';
export const EXTRACT_MODEL: KnowledgeModelChoice = { providerId: TEST_PROVIDER, model: 'extract-a' };
export const EXTRACT_MODEL_B: KnowledgeModelChoice = { providerId: TEST_PROVIDER, model: 'extract-b' };
export const DEEP_MODEL: KnowledgeModelChoice = { providerId: TEST_PROVIDER, model: 'deep-a' };
export const EMBED_MODEL: EmbeddingRef = { providerId: TEST_PROVIDER, model: 'embed-a' };
export const EMBED_MODEL_B: EmbeddingRef = { providerId: TEST_PROVIDER, model: 'embed-b' };

export interface FakeExtractionContext {
	model: string;
	path: string;
	title: string;
	headingPath: string[];
	text: string;
}

export const FAKE_ENTITY_DICTIONARY: ReadonlyArray<{ name: string; type: string; aliases?: string[] }> = [
	{ name: '知识库', type: '概念' },
	{ name: '向量', type: '技术' },
	{ name: 'SQLite', type: '技术' },
	{ name: 'Obsidian', type: '产品' },
	{ name: '共享实体', type: '概念' },
	{ name: '阿尔法系统', type: '项目' },
	{ name: '贝塔模块', type: '项目' },
	{ name: '苹果', type: '物品' },
	{ name: '香蕉', type: '物品' },
	{ name: 'DeepSeek', type: '组织' },
];

export function detectEntities(text: string): Array<{ name: string; type: string; aliases: string[] }> {
	const result: Array<{ name: string; type: string; aliases: string[] }> = [];
	for (const entity of FAKE_ENTITY_DICTIONARY) {
		if (text.includes(entity.name) || (entity.aliases ?? []).some((alias) => text.includes(alias))) {
			result.push({ name: entity.name, type: entity.type, aliases: [...(entity.aliases ?? [])] });
		}
	}
	return result;
}

export function defaultExtractionJson(context: FakeExtractionContext): string {
	const firstLine = context.text.split('\n').map((line) => line.trim()).find(Boolean) ?? context.title;
	const pointTitle = firstLine.replace(/^#+\s*/u, '').slice(0, 60) || context.title || '未命名知识点';
	const entities = detectEntities(context.text);
	if (!entities.length) entities.push({ name: context.title.slice(0, 40) || '主题', type: '文档', aliases: [] });
	const relations = [
		{ source: { kind: 'entity', name: entities[0]!.name }, target: { kind: 'knowledge', name: pointTitle }, type: '包含', description: '片段提到该实体' },
		...(entities.length > 1 ? [{
			source: { kind: 'entity', name: entities[0]!.name }, target: { kind: 'entity', name: entities[1]!.name }, type: '关联', description: '共同出现',
		}] : []),
	];
	const keywords = [...new Set(tokenizeSearchText(context.text))].filter((token) => token.length > 1).slice(0, 5);
	return JSON.stringify({
		knowledgePoint: {
			title: pointTitle,
			summary: `${context.model}: ${context.text.replace(/\s+/gu, ' ').slice(0, 120)}`,
			content: context.text.slice(0, 2000),
			category: `测试-${context.model}`,
			keywords: keywords.length ? keywords : ['测试'],
		},
		entities: entities.map((entity) => ({
			name: entity.name, type: entity.type, description: `实体：${entity.name}`, aliases: entity.aliases,
		})),
		relations,
	});
}

export interface FakeCompletionCall {
	index: number;
	purpose: 'extract' | 'extract-batch' | 'query-entities' | 'rerank';
	choice: KnowledgeModelChoice;
	system: string;
	user: string;
	responseSchema?: Record<string, unknown>;
	extractText?: string;
	extractPath?: string;
	/** 批量提炼时本包包含的片段编号（内容指纹）。 */
	batchIds?: string[];
}

export interface FakeEmbedCall {
	index: number;
	ref: EmbeddingRef;
	texts: string[];
	query: boolean;
}

export interface FakeGatewayOptions {
	dimensions?: number;
	price?: { input: number; output: number } | null;
	embeddingSpaceSalt?: string;
	embeddingIdentitySalt?: string;
	embeddingEndpoint?: string;
	completionIdentitySalt?: string;
	completionAddress?: string;
	embeddingRestricted?: boolean;
	embeddingBatch?: number;
	embeddingInputLimit?: number;
	embeddingTotalLimit?: number;
	structuredOutput?: boolean;
	completeDelayMs?: number;
	embedDelayMs?: number;
	contextLimits?: { contextWindow: number; maxTokens: number };
}

function refKey(ref: EmbeddingRef): string {
	return `${ref.providerId || 'builtin'}/${ref.model}`;
}

function fnv1a(text: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

export function vectorizeText(text: string, dimensions: number): Float32Array {
	const vector = new Float32Array(dimensions);
	for (const token of tokenizeSearchText(text)) {
		if (!token) continue;
		const slot = fnv1a(token) % dimensions;
		vector[slot] = (vector[slot] ?? 0) + 1;
	}
	let norm = 0;
	for (let i = 0; i < dimensions; i++) norm += vector[i]! * vector[i]!;
	if (!(norm > 0)) vector[0] = 1;
	else {
		norm = Math.sqrt(norm);
		for (let i = 0; i < dimensions; i++) vector[i] = vector[i]! / norm;
	}
	return vector;
}

export function basisVector(slot: number, dimensions = 64): Float32Array {
	const vector = new Float32Array(dimensions);
	vector[slot % dimensions] = 1;
	return vector;
}

export function estimateTokens(text: string): number {
	return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 2));
}

const wait = (ms: number) => new Promise<void>((resolve) => { nodeSetTimeout(resolve, ms); });

/** 离线可控的假模型网关：所有调用都过授权回调，便于验证未授权不出网。 */
export class FakeKnowledgeGateway implements KnowledgeGateway {
	readonly completeCalls: FakeCompletionCall[] = [];
	readonly embedCalls: FakeEmbedCall[] = [];
	readonly dimensions: number;
	active = 0;
	maxActive = 0;
	price: { input: number; output: number } | null;
	structuredOutput: boolean;
	embeddingSpaceSalt: string;
	embeddingIdentitySalt: string;
	embeddingEndpoint: string;
	completionIdentitySalt: string;
	completionAddress: string;
	embeddingRestricted: boolean;
	embeddingBatch?: number;
	embeddingInputLimit?: number;
	embeddingTotalLimit?: number;
	completeDelayMs: number;
	embedDelayMs: number;
	contextWindow?: { contextWindow: number; maxTokens: number };
	readonly availableCompletions = new Set<string>();
	readonly availableEmbeddings = new Set<string>();
	readonly embeddingDimensions = new Map<string, number>();
	embedImpl?: (texts: string[], query: boolean, ref: EmbeddingRef) => Float32Array[];
	completeHandler?: (
		request: KnowledgeCompletionRequest,
		context: { call: FakeCompletionCall; defaultContent: string },
	) => Promise<string | { content: string; usage?: { inputTokens?: number; outputTokens?: number; cost?: number } }>
		| string | { content: string; usage?: { inputTokens?: number; outputTokens?: number; cost?: number } };
	onComplete?: (request: KnowledgeCompletionRequest, call: FakeCompletionCall) => Promise<void> | void;
	onEmbed?: (request: KnowledgeEmbeddingRequest, call: FakeEmbedCall) => Promise<void> | void;
	extractFailure?: (call: FakeCompletionCall) => Error | 'invalid' | undefined;
	embedFailure?: (call: FakeEmbedCall) => Error | undefined;
	queryEntities?: string[] | ((query: string) => string[]);
	queryEntitiesFailure?: Error;
	rerank?: (query: string, candidates: ReadonlyArray<{ title: string; summary: string }>) => number[] | Promise<number[]>;
	rerankFailure?: Error;

	constructor(options: FakeGatewayOptions = {}) {
		this.dimensions = options.dimensions ?? 64;
		this.price = options.price === undefined ? { input: 1, output: 2 } : options.price;
		this.structuredOutput = options.structuredOutput ?? true;
		this.embeddingSpaceSalt = options.embeddingSpaceSalt ?? 'space-1';
		this.embeddingIdentitySalt = options.embeddingIdentitySalt ?? 'identity-1';
		this.embeddingEndpoint = options.embeddingEndpoint ?? 'https://embed.test.test/v1';
		this.completionIdentitySalt = options.completionIdentitySalt ?? 'completion-1';
		this.completionAddress = options.completionAddress ?? 'https://models.test.test/v1';
		this.embeddingRestricted = options.embeddingRestricted ?? false;
		this.embeddingBatch = options.embeddingBatch;
		this.embeddingInputLimit = options.embeddingInputLimit;
		this.embeddingTotalLimit = options.embeddingTotalLimit;
		this.completeDelayMs = options.completeDelayMs ?? 0;
		this.embedDelayMs = options.embedDelayMs ?? 0;
		this.contextWindow = options.contextLimits;
		this.availableCompletions.add(`${EXTRACT_MODEL.providerId}/${EXTRACT_MODEL.model}`);
		this.availableCompletions.add(`${DEEP_MODEL.providerId}/${DEEP_MODEL.model}`);
		this.availableEmbeddings.add(refKey(EMBED_MODEL));
		this.availableEmbeddings.add(refKey(EMBED_MODEL_B));
	}

	addCompletionModel(choice: KnowledgeModelChoice): void {
		this.availableCompletions.add(`${choice.providerId}/${choice.model}`);
	}

	completionBinding(choice: KnowledgeModelChoice): KnowledgeReceiverBindingInfo | undefined {
		const key = `${choice.providerId}/${choice.model}`;
		if (!this.availableCompletions.has(key)) return undefined;
		return {
			providerId: choice.providerId,
			model: choice.model,
			identity: `completion:${key}:${this.completionIdentitySalt}:${this.completionAddress}`,
			address: this.completionAddress,
			api: 'openai',
			local: false,
			restricted: false,
		};
	}

	embeddingBinding(ref: EmbeddingRef): KnowledgeEmbeddingBindingInfo | undefined {
		const key = refKey(ref);
		if (!this.availableEmbeddings.has(key)) return undefined;
		const dimensions = this.embeddingDimensions.get(key) ?? this.dimensions;
		const space = `${key}:${dimensions}:${this.embeddingSpaceSalt}`;
		const endpoint = `${this.embeddingEndpoint}/${key}`;
		return {
			providerId: ref.providerId,
			model: ref.model,
			identity: `embedding:${key}:${this.embeddingIdentitySalt}:${endpoint}:${space}`,
			address: endpoint,
			api: 'embedding',
			local: false,
			restricted: this.embeddingRestricted,
			space,
			endpoint,
			dimensions,
			...(this.embeddingBatch !== undefined ? { batch: this.embeddingBatch } : {}),
			...(this.embeddingInputLimit !== undefined ? { inputLimit: this.embeddingInputLimit } : {}),
			...(this.embeddingTotalLimit !== undefined ? { totalLimit: this.embeddingTotalLimit } : {}),
		};
	}

	modelPrice(choice: KnowledgeModelChoice): { input: number; output: number; endpoint: string } | undefined {
		if (!this.price) return undefined;
		return { ...this.price, endpoint: `test:${choice.providerId}/${choice.model}` };
	}

	modelCapabilities(choice: KnowledgeModelChoice): { structuredOutput?: boolean } {
		void choice;
		return { structuredOutput: this.structuredOutput };
	}

	contextLimits(): { contextWindow: number; maxTokens: number } {
		return this.contextWindow ?? { contextWindow: 32_000, maxTokens: 4096 };
	}

	private enter(): void {
		this.active++;
		this.maxActive = Math.max(this.maxActive, this.active);
	}

	private leave(): void {
		this.active--;
	}

	async complete(request: KnowledgeCompletionRequest): Promise<{ content: string; usage: { inputTokens?: number; outputTokens?: number; cost?: number } }> {
		const binding = this.completionBinding(request.choice);
		if (!binding) throw new Error('Model unavailable.');
		request.authorize({ binding, address: binding.address });
		const call: FakeCompletionCall = {
			index: this.completeCalls.length,
			purpose: request.purpose,
			choice: { ...request.choice },
			system: request.system,
			user: request.user,
			...(request.responseSchema ? { responseSchema: request.responseSchema } : {}),
		};
		let defaultContent: string;
		if (request.purpose === 'extract-batch') {
			const parsed = JSON.parse(request.user) as Record<string, unknown>;
			const path = typeof parsed['文档路径'] === 'string' ? parsed['文档路径'] : '';
			const title = typeof parsed['文档标题'] === 'string' ? parsed['文档标题'] : '';
			const list = parsed['片段列表'];
			assert.ok(Array.isArray(list), '批量提炼缺少片段列表');
			const chunks = list.map((item: Record<string, unknown>) => {
				const { 片段编号: id, 片段原文: text, 标题路径: headingPath } = item;
				assert.ok(typeof id === 'string' && typeof text === 'string', '片段编号和原文必须是字符串');
				assert.ok(Array.isArray(headingPath) && headingPath.every(part => typeof part === 'string'), '标题路径必须是字符串数组');
				return { id, text, headingPath };
			});
			call.batchIds = chunks.map(({ id }) => id);
			call.extractPath = path;
			call.extractText = chunks.map(({ text }) => text).join('\n');
			defaultContent = JSON.stringify({
				results: chunks.map(({ id, text, headingPath }) => ({
					id,
					...JSON.parse(defaultExtractionJson({
						model: request.choice.model, path, title, headingPath, text,
					})) as Record<string, unknown>,
				})),
			});
		} else if (request.purpose === 'extract') {
			const parsed = JSON.parse(request.user) as Record<string, unknown>;
			const text = typeof parsed['片段原文'] === 'string' ? parsed['片段原文'] : '';
			const path = typeof parsed['文档路径'] === 'string' ? parsed['文档路径'] : '';
			const title = typeof parsed['文档标题'] === 'string' ? parsed['文档标题'] : '';
			const headingPath = Array.isArray(parsed['标题路径']) ? parsed['标题路径'].map(String) : [];
			call.extractText = text;
			call.extractPath = path;
			defaultContent = defaultExtractionJson({ model: request.choice.model, path, title, headingPath, text });
		} else if (request.purpose === 'query-entities') {
			const configured = this.queryEntities;
			const entities = typeof configured === 'function' ? configured(request.user)
				: Array.isArray(configured) ? configured : detectEntities(request.user).map((entity) => entity.name);
			defaultContent = JSON.stringify({ entities });
		} else {
			const parsed = JSON.parse(request.user) as { 问题?: string; 候选?: Array<{ 标题?: string; 摘要?: string }> };
			const candidates = Array.isArray(parsed.候选) ? parsed.候选.map((item) => ({ title: String(item.标题 ?? ''), summary: String(item.摘要 ?? '') })) : [];
			const ranking = this.rerank ? await this.rerank(String(parsed.问题 ?? ''), candidates) : candidates.map((_, index) => index);
			defaultContent = JSON.stringify({ ranking });
		}
		this.completeCalls.push(call);
		this.enter();
		try {
			if (this.completeDelayMs > 0) await wait(this.completeDelayMs);
			await this.onComplete?.(request, call);
			request.signal.throwIfAborted();
			if (request.purpose === 'extract' || request.purpose === 'extract-batch') {
				const failure = this.extractFailure?.(call);
				if (failure instanceof Error) throw failure;
				if (failure === 'invalid') return { content: 'not a json object', usage: { inputTokens: 10, outputTokens: 3 } };
			}
			if (request.purpose === 'query-entities' && this.queryEntitiesFailure) throw this.queryEntitiesFailure;
			if (request.purpose === 'rerank' && this.rerankFailure) throw this.rerankFailure;
			const handled = await this.completeHandler?.(request, { call, defaultContent });
			const content = typeof handled === 'string' ? handled : handled ? handled.content : defaultContent;
			const usage = typeof handled === 'object' && handled !== null && handled.usage
				? handled.usage
				: { inputTokens: estimateTokens(request.system + request.user), outputTokens: estimateTokens(content) };
			request.signal.throwIfAborted();
			request.authorize({ binding: this.completionBinding(request.choice) ?? binding, address: binding.address });
			if (request.onUsage) request.onUsage(usage);
			return { content, usage };
		} finally {
			this.leave();
		}
	}

	async embed(request: KnowledgeEmbeddingRequest): Promise<Float32Array[]> {
		const binding = this.embeddingBinding(request.ref);
		if (!binding) throw new Error('Embedding unavailable.');
		request.authorize(binding);
		const call: FakeEmbedCall = {
			index: this.embedCalls.length,
			ref: { ...request.ref },
			texts: [...request.texts],
			query: request.query,
		};
		this.embedCalls.push(call);
		this.enter();
		try {
			if (this.embedDelayMs > 0) await wait(this.embedDelayMs);
			await this.onEmbed?.(request, call);
			request.signal.throwIfAborted();
			const failure = this.embedFailure?.(call);
			if (failure) throw failure;
			const dimensions = binding.dimensions ?? this.dimensions;
			const vectors = this.embedImpl
				? this.embedImpl(request.texts, request.query, request.ref)
				: request.texts.map((text) => vectorizeText(text, dimensions));
			request.authorize(this.embeddingBinding(request.ref) ?? binding);
			return vectors;
		} finally {
			this.leave();
		}
	}

	resetCounters(): void {
		this.completeCalls.length = 0;
		this.embedCalls.length = 0;
		this.maxActive = 0;
	}
}

export async function writeVaultFile(root: string, relativePath: string, content: string | Uint8Array): Promise<void> {
	const absolute = join(root, relativePath);
	await mkdir(dirname(absolute), { recursive: true });
	await writeFile(absolute, content);
}

export async function removeVaultPath(root: string, relativePath: string): Promise<void> {
	await rm(join(root, relativePath), { recursive: true, force: true });
}

export async function moveVaultPath(root: string, oldPath: string, newPath: string): Promise<void> {
	const target = join(root, newPath);
	await mkdir(dirname(target), { recursive: true });
	await rename(join(root, oldPath), target);
}

export class FakeVault implements KnowledgeVaultLike {
	private readonly createHandlers = new Set<(file: KnowledgeVaultFile) => void>();
	private readonly modifyHandlers = new Set<(file: KnowledgeVaultFile) => void>();
	private readonly deleteHandlers = new Set<(file: KnowledgeVaultFile) => void>();
	private readonly renameHandlers = new Set<(file: KnowledgeVaultFile, oldPath: string) => void>();

	on(event: 'create' | 'modify' | 'delete', callback: (file: KnowledgeVaultFile) => void): { off(): void };
	on(event: 'rename', callback: (file: KnowledgeVaultFile, oldPath: string) => void): { off(): void };
	on(event: string, callback: (...args: never[]) => void): { off(): void } {
		if (event === 'rename') {
			const handler = callback as unknown as (file: KnowledgeVaultFile, oldPath: string) => void;
			this.renameHandlers.add(handler);
			return { off: () => { this.renameHandlers.delete(handler); } };
		}
		const handler = callback as unknown as (file: KnowledgeVaultFile) => void;
		const target = event === 'create' ? this.createHandlers : event === 'modify' ? this.modifyHandlers : this.deleteHandlers;
		target.add(handler);
		return { off: () => { target.delete(handler); } };
	}

	emitCreate(path: string, isDirectory = false): void {
		for (const handler of this.createHandlers) handler(isDirectory ? { path, children: [] } : { path });
	}

	emitModify(path: string): void {
		for (const handler of this.modifyHandlers) handler({ path });
	}

	emitDelete(path: string, isDirectory = false): void {
		for (const handler of this.deleteHandlers) handler(isDirectory ? { path, children: [] } : { path });
	}

	emitRename(path: string, oldPath: string, isDirectory = false): void {
		for (const handler of this.renameHandlers) handler(isDirectory ? { path, children: [] } : { path }, oldPath);
	}
}

export const TEST_DEVICE_ID = 'test-device-1';

export interface TestServiceOptions {
	gateway?: FakeKnowledgeGateway;
	legacyPreferences?: unknown;
	debounceMs?: number;
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	maxAttempts?: number;
	loadPdfJs?: KnowledgeServiceOptions['loadPdfJs'];
	parseLimits?: KnowledgeServiceOptions['parseLimits'];
	configDir?: string;
	deviceId?: string | null;
	/** 既有测试默认关闭打包以保持逐块语义；打包专项测试显式传 auto。 */
	extractionBatching?: 'auto' | 'off';
}
export interface TestServiceContext {
	root: string;
	gateway: FakeKnowledgeGateway;
	service: KnowledgeService;
}

export async function setupTestService(t: TestContext, options: TestServiceOptions = {}): Promise<TestServiceContext> {
	const root = await tempDir(t, 'scribe-knowledge-svc-');
	const gateway = options.gateway ?? new FakeKnowledgeGateway();
	const clock = options.now && options.sleep ? { now: options.now, sleep: options.sleep } : options.now ? { now: options.now, sleep: manualClock().sleep } : manualClock();
	const opened = await openKnowledgeService({
		vaultRoot: root,
		gateway,
		debounceMs: options.debounceMs ?? 0,
		now: clock.now,
		sleep: clock.sleep,
		...(options.deviceId === null ? {} : { deviceId: options.deviceId ?? TEST_DEVICE_ID }),
		...(options.legacyPreferences !== undefined ? { legacyPreferences: options.legacyPreferences } : {}),
		...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
		...(options.loadPdfJs !== undefined ? { loadPdfJs: options.loadPdfJs } : {}),
		...(options.parseLimits ? { parseLimits: options.parseLimits } : {}),
		...(options.configDir ? { configDir: options.configDir } : {}),
	});
	assert.equal(opened.status, 'ready');
	if (opened.status !== 'ready') throw new Error('knowledge service unavailable');
	t.after(() => opened.service.dispose());
	await opened.service.updateConfig({ extractionBatching: options.extractionBatching ?? 'off' });
	return { root, gateway, service: opened.service };
}

export async function configureService(
	service: KnowledgeService,
	overrides: Parameters<KnowledgeService['updateConfig']>[0] = {},
): Promise<void> {
	await service.updateConfig({
		extractionModel: EXTRACT_MODEL,
		deepModel: null,
		embeddingModel: EMBED_MODEL,
		...overrides,
	});
}

export async function enableAndFlush(service: KnowledgeService): Promise<void> {
	await service.authorize();
	await service.enable();
	await service.flush();
}

export async function reauthorizeAndFlush(service: KnowledgeService): Promise<void> {
	await service.authorize();
	await service.flush();
}

export interface ManualClock {
	now: () => number;
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	waits: number[];
}

export function manualClock(start = 1_800_000_000_000): ManualClock {
	let current = start;
	const waits: number[] = [];
	return {
		now: () => current,
		sleep: async (ms, signal) => {
			signal?.throwIfAborted();
			waits.push(ms);
			current += ms;
		},
		waits,
	};
}
