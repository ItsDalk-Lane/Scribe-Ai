import { createHash } from 'node:crypto';
import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from 'node:timers';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { nodeRequire } from '../../communication/nodeRequire';
import type { MemoryV2QuickEmbedder } from './quickTypes';

/** 所有可选本地检索分支共用的等待上限；超时后使用已完成结果，迟到答案直接丢弃。 */
export const OPTIONAL_RETRIEVAL_TIMEOUT_MS = 200;

export function memoryV2VectorCachePath(vaultRoot: string): string {
	return join(vaultRoot, '.scribe-ai', 'memory-v2', 'archive-vectors.json');
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/** 条目内容指纹：模型、版本或内容任何一项变化都不能复用旧向量。 */
export function memoryV2VectorContentHash(input: {
	title: string; summary: string; conditions: string; subject?: string; topic?: string; evidenceKind: string;
}): string {
	return sha256(JSON.stringify([
		'title', input.title, 'summary', input.summary, 'conditions', input.conditions,
		'subject', input.subject ?? '', 'topic', input.topic ?? '', 'evidence', input.evidenceKind,
	]));
}

/** 索引身份包含库、范围、条目、内容版本、模型版本与向量维度。 */
export function memoryV2VectorKey(input: {
	libraryId: string; scopeType: string; scopeKey: string; recordId: string; version: number;
	contentHash: string; identity: string; dimensions: number;
}): string {
	return sha256(JSON.stringify([
		'scribe-memory-v2-vector', input.libraryId, input.scopeType, input.scopeKey, input.recordId, input.version,
		input.contentHash, input.identity, input.dimensions,
	]));
}

export interface MemoryV2VectorFile {
	version: 1;
	/** 已原子发布的本机任务，重启时仅复用仍满足模型、授权和内容版本的向量。 */
	publication?:string;
	identity: string;
	dimensions: number;
	rows: { key: string; vector: number[] }[];
}

export type MemoryV2VectorLoad =
	| { status: 'no-store' }
	| { status: 'corrupt' }
	| { status: 'identity-mismatch' }
	| { status: 'dimension-mismatch' }
	| { status: 'timeout' }
	| { status: 'skipped' }
	| { status: 'ok'; identity: string; dimensions: number; vectors: Map<string, Float32Array> };

interface ParsedVectorData {
	status: 'corrupt' | 'identity-mismatch' | 'dimension-mismatch' | 'ok' | 'timeout' | 'aborted';
	identity?: string;
	dimensions?: number;
	rows?: { key: string; vector: Float32Array }[];
}

type WorkerConstructor = typeof import('node:worker_threads').Worker;
export type WorkerLoader = () => Promise<WorkerConstructor | undefined> | WorkerConstructor | undefined;

async function loadWorkerConstructor(loader?: WorkerLoader): Promise<WorkerConstructor | undefined> {
	if (loader) {
		try {
			const ctor = await loader();
			return typeof ctor === 'function' ? ctor : undefined;
		} catch {
			return undefined;
		}
	}
	try {
		const module = nodeRequire('node:worker_threads') as { Worker?: unknown };
		return typeof module?.Worker === 'function' ? module.Worker as WorkerConstructor : undefined;
	} catch {
		return undefined;
	}
}

// 自包含实现，供小索引与独立 worker 共用；只读解析已有缓存，绝不补算或写回。
function parseMemoryV2VectorData(raw: string, expectedIdentity: string, expectedDimensions: number | undefined): ParsedVectorData {
	let parsed: unknown;
	try { parsed = JSON.parse(raw); } catch { return { status: 'corrupt' }; }
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'corrupt' };
	const file = parsed as { version?: unknown; identity?: unknown; dimensions?: unknown; rows?: unknown };
	if (file.version !== 1 || typeof file.identity !== 'string' || !file.identity.trim()
		|| typeof file.dimensions !== 'number' || !Number.isSafeInteger(file.dimensions)
		|| file.dimensions < 1 || file.dimensions > 4_096
		|| !Array.isArray(file.rows) || file.rows.length > 10_000) return { status: 'corrupt' };
	const dimensions = file.dimensions;
	if (expectedIdentity && file.identity !== expectedIdentity) return { status: 'identity-mismatch' };
	if (expectedDimensions !== undefined && dimensions !== expectedDimensions) return { status: 'dimension-mismatch' };
	const rows: { key: string; vector: Float32Array }[] = [];
	for (const row of file.rows) {
		if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
		const record = row as { key?: unknown; vector?: unknown };
		if (typeof record.key !== 'string' || record.key.length > 256 || !Array.isArray(record.vector)
			|| record.vector.length !== dimensions
			|| !record.vector.every((item: unknown) => typeof item === 'number' && Number.isFinite(item))) continue;
		rows.push({ key: record.key, vector: Float32Array.from(record.vector as number[]) });
	}
	return { status: 'ok', identity: file.identity, dimensions, rows };
}

const isolatedParseThreshold = 128 * 1024;

async function parseVectorsInWorker(
	WorkerCtor: WorkerConstructor,
	raw: string, expectedIdentity: string, expectedDimensions: number | undefined,
	signal: AbortSignal | undefined, deadlineAt: number | undefined,
): Promise<ParsedVectorData | undefined> {
	if (signal?.aborted) return { status: 'aborted' };
	if (deadlineAt !== undefined && performance.now() >= deadlineAt) return { status: 'timeout' };
	const source = parseMemoryV2VectorData.toString();
	const script = [
		"const { parentPort, workerData } = require('node:worker_threads');",
		`const parse = (${source});`,
		'try {',
		'  const result = parse(workerData.raw, workerData.identity, workerData.dimensions);',
		'  const rows = Array.isArray(result.rows) ? result.rows.map((row) => ({ key: row.key, vector: row.vector })) : undefined;',
		'  parentPort.postMessage({ ...result, ...(rows ? { rows } : {}) }, rows ? rows.map((row) => row.vector.buffer) : []);',
		'} catch (error) {',
		'  parentPort.postMessage({ status: "corrupt", error: String((error && error.message) || error) });',
		'}',
	].join('\n');
	let worker: import('node:worker_threads').Worker;
	try {
		worker = new WorkerCtor(script, { eval: true, workerData: { raw, identity: expectedIdentity, dimensions: expectedDimensions } });
		worker.unref?.();
	} catch {
		return undefined;
	}
	const cancel = () => { void worker.terminate().catch(() => undefined); };
	const remaining = deadlineAt === undefined ? undefined : deadlineAt - performance.now();
	if (remaining !== undefined && remaining <= 0) { cancel(); return { status: 'timeout' }; }
	if (signal?.aborted) { cancel(); return { status: 'aborted' }; }
	return await new Promise<ParsedVectorData | undefined>(resolve => {
		let done = false;
		let timer: ReturnType<typeof nodeSetTimeout> | undefined;
		const finish = (value: ParsedVectorData | undefined) => {
			if (done) return;
			done = true;
			if (timer) nodeClearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve(value);
		};
		const onAbort = () => { cancel(); finish({ status: 'aborted' }); };
		timer = nodeSetTimeout(() => { cancel(); finish({ status: 'timeout' }); },
			Math.max(1, (deadlineAt ?? performance.now() + 10_000) - performance.now()));
		signal?.addEventListener('abort', onAbort, { once: true });
		worker.once('message', (message: { status?: string; identity?: string; dimensions?: number; rows?: { key: string; vector: Float32Array }[] }) => {
			cancel();
			if (message?.status !== 'ok') {
				if (message?.status === 'identity-mismatch' || message?.status === 'dimension-mismatch' || message?.status === 'corrupt') {
					finish({ status: message.status });
				} else finish(undefined);
				return;
			}
			finish({
				status: 'ok',
				identity: message.identity,
				dimensions: message.dimensions,
				rows: Array.isArray(message.rows) ? message.rows.map(row => ({ key: row.key, vector: row.vector })) : [],
			});
		});
		worker.once('error', () => { cancel(); finish(undefined); });
		worker.once('exit', () => { if (!done) finish(undefined); });
	});
}

async function readVectorFileWithDeadline(path: string, signal: AbortSignal | undefined, deadlineAt: number | undefined): Promise<{ status: 'ok'; raw: string } | { status: 'no-store' } | { status: 'timeout' }> {
	if (signal?.aborted) return { status: 'no-store' };
	if (deadlineAt !== undefined && performance.now() >= deadlineAt) return { status: 'timeout' };
	const controller = new AbortController();
	let timedOut = false;
	const onAbort = () => controller.abort(signal?.reason);
	signal?.addEventListener('abort', onAbort, { once: true });
	const timer = deadlineAt !== undefined
		? nodeSetTimeout(() => { timedOut = true; controller.abort(new Error('vector read timeout')); }, Math.max(1, deadlineAt - performance.now()))
		: undefined;
	try {
		const raw = await readFile(path, { encoding: 'utf8', signal: controller.signal });
		if (signal?.aborted) return { status: 'no-store' };
		if (timedOut || (deadlineAt !== undefined && performance.now() >= deadlineAt)) return { status: 'timeout' };
		return { status: 'ok', raw };
	} catch {
		if (timedOut || (deadlineAt !== undefined && performance.now() >= deadlineAt)) return { status: 'timeout' };
		return { status: 'no-store' };
	} finally {
		if (timer) nodeClearTimeout(timer);
		signal?.removeEventListener('abort', onAbort);
	}
}

/** 只读已有向量缓存：大索引仅在具备独立线程隔离时解析，缺失能力时不退回同步解析；绝不补算或写回。 */
export async function loadMemoryV2Vectors(
	path: string,
	embedder: MemoryV2QuickEmbedder | undefined,
	options: { signal?: AbortSignal; deadlineAt?: number; loadWorker?: WorkerLoader } = {},
): Promise<MemoryV2VectorLoad> {
	if (options.signal?.aborted) return { status: 'no-store' };
	if (options.deadlineAt !== undefined && performance.now() >= options.deadlineAt) return { status: 'timeout' };
	let size = 0;
	try {
		const info = await stat(path);
		if (!info.isFile()) return { status: 'no-store' };
		size = info.size;
	} catch {
		return { status: 'no-store' };
	}
	if (options.signal?.aborted) return { status: 'no-store' };
	if (options.deadlineAt !== undefined && performance.now() >= options.deadlineAt) return { status: 'timeout' };
	let workerCtor: WorkerConstructor | undefined;
	if (size >= isolatedParseThreshold) {
		workerCtor = await loadWorkerConstructor(options.loadWorker);
		if (options.signal?.aborted) return { status: 'no-store' };
		if (options.deadlineAt !== undefined && performance.now() >= options.deadlineAt) return { status: 'timeout' };
		// 不具备独立线程能力时提前跳过大索引解析，绝不退回主线程同步解析。
		if (!workerCtor) return { status: 'skipped' };
	}
	const readResult = await readVectorFileWithDeadline(path, options.signal, options.deadlineAt);
	if (readResult.status !== 'ok') return readResult;
	const raw = readResult.raw;
	let expectedIdentity = '';
	let expectedDimensions: number | undefined;
	try {
		expectedIdentity = embedder?.identity() ?? '';
		expectedDimensions = embedder?.dimensions?.();
	} catch { return { status: 'corrupt' }; }
	let data: ParsedVectorData;
	if (raw.length >= isolatedParseThreshold || size >= isolatedParseThreshold) {
		workerCtor ??= await loadWorkerConstructor(options.loadWorker);
		if (!workerCtor) return { status: 'skipped' };
		const parsed = await parseVectorsInWorker(workerCtor, raw, expectedIdentity, expectedDimensions, options.signal, options.deadlineAt);
		// 大索引 worker 隔离不可用或执行失败时提前跳过，不退回主线程同步解析。
		if (!parsed) return { status: 'skipped' };
		data = parsed;
	} else {
		data = parseMemoryV2VectorData(raw, expectedIdentity, expectedDimensions);
	}
	if (data.status !== 'ok') {
		if (data.status === 'timeout') return { status: 'timeout' };
		if (data.status === 'aborted') return { status: 'no-store' };
		return { status: data.status };
	}
	const vectors = new Map<string, Float32Array>();
	for (const row of data.rows ?? []) vectors.set(row.key, row.vector);
	return { status: 'ok', identity: data.identity!, dimensions: data.dimensions!, vectors };
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
	if (a.length !== b.length || !a.length) return 0;
	let dot = 0;
	let left = 0;
	let right = 0;
	for (let index = 0; index < a.length; index++) {
		const x = a[index]!;
		const y = b[index]!;
		dot += x * y;
		left += x * x;
		right += y * y;
	}
	if (left <= 0 || right <= 0) return 0;
	return dot / Math.sqrt(left * right);
}

export interface QueryEmbeddingResult {
	status: 'used' | 'timeout' | 'error' | 'missing' | 'skipped';
	vector?: Float32Array;
}

/** 共享截止时间等待完整 Promise：到期立即返回 timeout；跨过截止时间同样拒绝迟到结果。 */
export async function awaitWithOptionalDeadline<T>(
	promise: Promise<T>,
	deadlineAt: number,
	signal?: AbortSignal,
): Promise<{ status: 'ok'; value: T } | { status: 'timeout' } | { status: 'aborted' } | { status: 'error' }> {
	if (signal?.aborted) { void promise.catch(() => undefined); return { status: 'aborted' }; }
	if (performance.now() >= deadlineAt) { void promise.catch(() => undefined); return { status: 'timeout' }; }
	return await new Promise(resolve => {
		let settled = false;
		const finish = (result: { status: 'ok'; value: T } | { status: 'timeout' } | { status: 'aborted' } | { status: 'error' }) => {
			if (settled) return;
			settled = true;
			nodeClearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve(result);
		};
		const onAbort = () => finish({ status: 'aborted' });
		const timer = nodeSetTimeout(() => finish({ status: 'timeout' }), Math.max(1, deadlineAt - performance.now()));
		signal?.addEventListener('abort', onAbort, { once: true });
		promise.then(
			value => {
				if (settled) return;
				if (signal?.aborted) { finish({ status: 'aborted' }); return; }
				// 接纳结果前必须再次核对绝对截止时间。
				if (performance.now() >= deadlineAt) { finish({ status: 'timeout' }); return; }
				finish({ status: 'ok', value });
			},
			() => {
				if (settled) return;
				if (performance.now() >= deadlineAt) { finish({ status: 'timeout' }); return; }
				finish({ status: 'error' });
			},
		);
	});
}

const allowedWorkerGlobals = new Set([
	'async', 'await', 'return', 'const', 'let', 'var', 'if', 'else', 'while', 'for', 'of', 'in', 'do', 'break',
	'continue', 'new', 'typeof', 'instanceof', 'void', 'delete', 'try', 'catch', 'finally', 'throw', 'true', 'false',
	'null', 'undefined', 'function', 'class', 'extends', 'super', 'yield', 'switch', 'case', 'default',
	'static', 'get', 'set',
	'performance', 'Math', 'Date', 'Number', 'String', 'Boolean', 'Array', 'Object', 'JSON', 'Map', 'Set', 'WeakMap',
	'WeakSet', 'Promise', 'Float32Array', 'Float64Array', 'Int32Array', 'Uint8Array', 'Uint32Array', 'Int16Array',
	'Uint16Array', 'Int8Array', 'Uint8ClampedArray', 'BigInt', 'Error', 'TypeError', 'RangeError', 'isFinite', 'isNaN',
	'parseInt', 'parseFloat', 'Infinity', 'NaN', 'setTimeout', 'clearTimeout', 'setInterval',
	'clearInterval', 'queueMicrotask', 'AbortController', 'AbortSignal', 'Buffer', 'structuredClone', 'TextEncoder',
	'TextDecoder', 'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent', 'Symbol', 'Reflect',
	'atob', 'btoa',
]);

function stripCommentsAndLiterals(source: string): string | undefined {
	let output = '';
	let index = 0;
	while (index < source.length) {
		const char = source[index]!;
		const next = source[index + 1];
		if (char === '/' && next === '/') {
			while (index < source.length && source[index] !== '\n') { output += ' '; index++; }
			continue;
		}
		if (char === '/' && next === '*') {
			output += '  '; index += 2;
			while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
				output += source[index] === '\n' ? '\n' : ' '; index++;
			}
			if (index < source.length) { output += '  '; index += 2; }
			continue;
		}
		if (char === '`') {
			output += ' '; index++;
			while (index < source.length && source[index] !== '`') {
				if (source[index] === '\\') { output += '  '; index += 2; continue; }
				// 模板字符串插值可能引用外部闭包变量，保守判定不可安全隔离。
				if (source[index] === '$' && source[index + 1] === '{') return undefined;
				output += source[index] === '\n' ? '\n' : ' '; index++;
			}
			if (index < source.length) { output += ' '; index++; }
			continue;
		}
		if (char === '"' || char === "'") {
			const quote = char;
			output += ' '; index++;
			while (index < source.length && source[index] !== quote) {
				if (source[index] === '\\') { output += '  '; index += 2; continue; }
				output += source[index] === '\n' ? '\n' : ' '; index++;
			}
			if (index < source.length) { output += ' '; index++; }
			continue;
		}
		output += char; index++;
	}
	return output;
}

function normalizedFunctionSource(fn: unknown): string | undefined {
	if (typeof fn !== 'function') return undefined;
	let source: string;
	try { source = fn.toString().trim(); } catch { return undefined; }
	if (!source || source.length > 4_000 || source.includes('[native code]')) return undefined;
	// 方法简写转换为函数表达式；箭头函数与 function 表达式保持原样。
	if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{/u.test(source) && !/^(?:async\s+)?function\b/u.test(source)) {
		source = source.replace(/^(async\s+)?([A-Za-z_$][\w$]*)\s*\(/u, (_match, asyncPrefix: string | undefined, name: string) =>
			`${asyncPrefix ?? ''}function ${name}(`);
	}
	return source;
}

/** 仅允许确认不依赖外层闭包/this 的纯自包含函数在独立线程中执行；存在任何不确定性即返回 false。 */
function canIsolateFunction(source: string): boolean {
	const stripped = stripCommentsAndLiterals(source)?.trim();
	if (!stripped) return false;
	const declared = new Set<string>();
	const fnName = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/u.exec(stripped);
	if (fnName?.[1]) declared.add(fnName[1]);
	let firstParen = stripped.indexOf('(');
	let bodyStart = 0;
	if (!stripped.startsWith('(') && !/^(?:async\s+)?function\b/u.test(stripped) && !/^async\s*\(/u.test(stripped)) {
		const arrow = /^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/u.exec(stripped);
		if (!arrow?.[1]) return false;
		declared.add(arrow[1]);
		firstParen = -1;
		bodyStart = arrow[0].length;
	}
	if (firstParen >= 0) {
		let depth = 0;
		let end = -1;
		for (let index = firstParen; index < stripped.length; index++) {
			const char = stripped[index];
			if (char === '(') depth++;
			else if (char === ')') { depth--; if (depth === 0) { end = index; break; } }
		}
		if (end <= firstParen) return false;
		const params = stripped.slice(firstParen + 1, end);
		// 带默认参数或复杂解构可能引用外部变量，保守跳过。
		if (/[={}[]/u.test(params)) return false;
		for (const match of params.matchAll(/[A-Za-z_$][\w$]*/gu)) declared.add(match[0]);
		bodyStart = end + 1;
	}
	const body = stripped.slice(bodyStart);
	for (const match of body.matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gu)) declared.add(match[1]!);
	for (const match of body.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/gu)) declared.add(match[1]!);
	const withoutProperties = stripped.replace(/(?:\?\.|\.)\s*[A-Za-z_$][\w$]*/gu, ' ');
	// 仅剥离对象字面量键（紧跟在 { 或 , 后的 ident:），避免把三元表达式中的外部变量误判为键。
	const withoutObjectKeys = withoutProperties.replace(/([{,]\s*)[A-Za-z_$][\w$]*\s*:/gu, '$1 ');
	for (const match of withoutObjectKeys.matchAll(/[A-Za-z_$][\w$]*/gu)) {
		const identifier = match[0];
		if (declared.has(identifier) || allowedWorkerGlobals.has(identifier)) continue;
		return false;
	}
	return true;
}

interface IsolatedWorkerHandle<T> {
	promise: Promise<T>;
	cancel: () => void;
}

function startIsolatedAvailable(
	WorkerCtor: WorkerConstructor,
	source: string,
	signal: AbortSignal | undefined,
): IsolatedWorkerHandle<boolean> | undefined {
	if (signal?.aborted) return undefined;
	const script = [
		"const { parentPort } = require('node:worker_threads');",
		'(async () => {',
		'  const keepAlive = setInterval(() => {}, 60_000);',
		'  try {',
		`    const fn = (${source});`,
		'    const available = Boolean(await fn());',
		'    parentPort.postMessage({ ok: true, available });',
		'  } catch (error) {',
		'    parentPort.postMessage({ ok: false, error: String((error && error.message) || error) });',
		'  } finally {',
		'    clearInterval(keepAlive);',
		'  }',
		'})();',
	].join('\n');
	let worker: import('node:worker_threads').Worker;
	try {
		worker = new WorkerCtor(script, { eval: true });
		worker.unref?.();
	} catch {
		return undefined;
	}
	const cancel = () => { void worker.terminate().catch(() => undefined); };
	const promise = new Promise<boolean>((resolve, reject) => {
		let done = false;
		const finish = (action: () => void) => {
			if (done) return;
			done = true;
			signal?.removeEventListener('abort', onAbort);
			action();
		};
		const onAbort = () => {
			finish(() => reject(new Error('isolated available aborted')));
			cancel();
		};
		worker.once('message', (message: { ok?: boolean; available?: boolean; error?: string }) => {
			if (message?.ok) finish(() => resolve(Boolean(message.available)));
			else finish(() => reject(new Error(message?.error || 'isolated available failed')));
			cancel();
		});
		worker.once('error', (error) => {
			finish(() => reject(error instanceof Error ? error : new Error(String(error))));
			cancel();
		});
		worker.once('exit', (code) => {
			if (!done) finish(() => reject(new Error(`isolated available exited with code ${code}`)));
		});
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener('abort', onAbort, { once: true });
		}
	});
	return { promise, cancel };
}

function startIsolatedEmbed(
	WorkerCtor: WorkerConstructor,
	source: string,
	query: string,
	signal: AbortSignal | undefined,
): IsolatedWorkerHandle<Float32Array[]> | undefined {
	if (signal?.aborted) return undefined;
	const script = [
		"const { parentPort, workerData } = require('node:worker_threads');",
		'(async () => {',
		'  const keepAlive = setInterval(() => {}, 60_000);',
		'  try {',
		`    const fn = (${source});`,
		'    const controller = new AbortController();',
		'    const result = await fn([workerData.query], true, controller.signal);',
		'    const vectors = Array.isArray(result) ? result.map((vector) => Array.from(vector)) : [];',
		'    parentPort.postMessage({ ok: true, vectors });',
		'  } catch (error) {',
		'    parentPort.postMessage({ ok: false, error: String((error && error.message) || error) });',
		'  } finally {',
		'    clearInterval(keepAlive);',
		'  }',
		'})();',
	].join('\n');
	let worker: import('node:worker_threads').Worker;
	try {
		worker = new WorkerCtor(script, { eval: true, workerData: { query } });
		worker.unref?.();
	} catch {
		return undefined;
	}
	const cancel = () => { void worker.terminate().catch(() => undefined); };
	const promise = new Promise<Float32Array[]>((resolve, reject) => {
		let done = false;
		const finish = (action: () => void) => {
			if (done) return;
			done = true;
			signal?.removeEventListener('abort', onAbort);
			action();
		};
		const onAbort = () => {
			finish(() => reject(new Error('isolated embed aborted')));
			cancel();
		};
		worker.once('message', (message: { ok?: boolean; vectors?: number[][]; error?: string }) => {
			if (message?.ok && Array.isArray(message.vectors)) {
				try {
					const vectors = message.vectors.map(vector => vector instanceof Float32Array ? vector : Float32Array.from(vector));
					finish(() => resolve(vectors));
				} catch (error) {
					finish(() => reject(error instanceof Error ? error : new Error(String(error))));
				}
			} else {
				finish(() => reject(new Error(message?.error || 'isolated embed failed')));
			}
			cancel();
		});
		worker.once('error', (error) => {
			finish(() => reject(error instanceof Error ? error : new Error(String(error))));
			cancel();
		});
		worker.once('exit', (code) => {
			if (!done) finish(() => reject(new Error(`isolated embed exited with code ${code}`)));
		});
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener('abort', onAbort, { once: true });
		}
	});
	return { promise, cancel };
}

/**
 * 最多一次本地查询向量计算：可用性检查、索引准备与计算共用同一个绝对截止时间；
 * 未声明独立工作线程隔离且无法安全放入独立线程的实现提前跳过，绝不退回主线程同步阻塞。
 */
export async function embedQueryWithTimeout(
	embedder: MemoryV2QuickEmbedder | undefined,
	query: string,
	signal: AbortSignal | undefined,
	timeoutMs: number,
	expectedDimensions: number | undefined,
	deadlineAt?: number,
	onStart?: () => void,
	loadWorker?: WorkerLoader,
): Promise<QueryEmbeddingResult> {
	if (!embedder) return { status: 'missing' };
	const deadline = deadlineAt ?? performance.now() + Math.max(1, timeoutMs);
	if (signal?.aborted) return { status: 'error' };
	if (performance.now() >= deadline) return { status: 'timeout' };

	const selfIsolated = embedder.isolated === true;
	let embedSource: string | undefined;
	let availableSource: string | undefined;
	let workerCtor: WorkerConstructor | undefined;
	if (!selfIsolated) {
		// eslint-disable-next-line @typescript-eslint/unbound-method -- 只读取函数源码校验可隔离性，绝不直接脱离对象调用
		embedSource = normalizedFunctionSource(embedder.embed);
		if (!embedSource || !canIsolateFunction(embedSource)) return { status: 'skipped' };
		if (embedder.available) {
			// eslint-disable-next-line @typescript-eslint/unbound-method -- 只读取函数源码校验可隔离性
			availableSource = normalizedFunctionSource(embedder.available);
			if (!availableSource || !canIsolateFunction(availableSource)) return { status: 'skipped' };
		}
		workerCtor = await loadWorkerConstructor(loadWorker);
		if (signal?.aborted) return { status: 'error' };
		if (performance.now() >= deadline) return { status: 'timeout' };
		// 缺少独立线程能力时提前跳过，不退回主线程同步阻塞。
		if (!workerCtor) return { status: 'skipped' };
	}

	const controller = new AbortController();
	let settled = false;
	let timer: ReturnType<typeof nodeSetTimeout> | undefined;
	let cancelIsolated: (() => void) | undefined;
	let resolveOutcome!: (value: QueryEmbeddingResult) => void;
	const outcome = new Promise<QueryEmbeddingResult>(resolve => { resolveOutcome = resolve; });
	const stopReason = (): QueryEmbeddingResult | undefined => {
		if (signal?.aborted) return { status: 'error' };
		if (performance.now() >= deadline) return { status: 'timeout' };
		return undefined;
	};
	function finish(result: QueryEmbeddingResult): void {
		if (settled) return;
		settled = true;
		if (timer) nodeClearTimeout(timer);
		signal?.removeEventListener('abort', onAbort);
		cancelIsolated?.();
		cancelIsolated = undefined;
		if (result.status !== 'used' && !controller.signal.aborted) {
			try { controller.abort(new Error('optional retrieval stopped')); } catch { /* 已中止 */ }
		}
		resolveOutcome(result);
	}
	const onAbort = () => {
		try { controller.abort(signal?.reason ?? new Error('optional retrieval cancelled')); } catch { /* 已中止 */ }
		finish({ status: 'error' });
	};
	signal?.addEventListener('abort', onAbort, { once: true });
	const remaining = deadline - performance.now();
	if (remaining <= 0) finish({ status: 'timeout' });
	else {
		timer = nodeSetTimeout(() => {
			try { controller.abort(new Error('optional retrieval timeout')); } catch { /* 已中止 */ }
			finish({ status: 'timeout' });
		}, Math.max(1, remaining));

		const checkAvailable = async (): Promise<'ok' | 'missing' | 'skipped'> => {
			if (!embedder.available) return 'ok';
			if (selfIsolated) {
				const ready = await Promise.resolve().then(() => embedder.available!());
				return ready ? 'ok' : 'missing';
			}
			const handle = startIsolatedAvailable(workerCtor!, availableSource!, controller.signal);
			if (!handle) return 'skipped';
			if (settled) { handle.cancel(); return 'skipped'; }
			cancelIsolated = handle.cancel;
			try {
				const ready = await handle.promise;
				if (cancelIsolated === handle.cancel) cancelIsolated = undefined;
				return ready ? 'ok' : 'missing';
			} catch {
				if (cancelIsolated === handle.cancel) cancelIsolated = undefined;
				throw new Error('available failed');
			}
		};

		checkAvailable().then(availStatus => {
			if (settled) return;
			if (availStatus === 'skipped') { finish({ status: 'skipped' }); return; }
			if (availStatus !== 'ok') { finish({ status: 'missing' }); return; }
			const stoppedBeforeEmbed = stopReason();
			if (stoppedBeforeEmbed) { finish(stoppedBeforeEmbed); return; }
			onStart?.();
			const invoke = async (): Promise<{ status: 'ok'; vectors: Float32Array[] } | { status: 'skipped' }> => {
				if (selfIsolated) {
					const vectors = await Promise.resolve().then(() => embedder.embed([query], true, controller.signal));
					return { status: 'ok', vectors };
				}
				const isolated = startIsolatedEmbed(workerCtor!, embedSource!, query, controller.signal);
				if (!isolated) return { status: 'skipped' };
				if (settled) { isolated.cancel(); return { status: 'skipped' }; }
				const stoppedAfterStart = stopReason();
				if (stoppedAfterStart) { isolated.cancel(); finish(stoppedAfterStart); return { status: 'skipped' }; }
				cancelIsolated = isolated.cancel;
				try {
					const vectors = await isolated.promise;
					if (cancelIsolated === isolated.cancel) cancelIsolated = undefined;
					return { status: 'ok', vectors };
				} catch (error) {
					if (cancelIsolated === isolated.cancel) cancelIsolated = undefined;
					throw error;
				}
			};
			invoke().then(res => {
				if (settled) return;
				if (res.status === 'skipped') { finish({ status: 'skipped' }); return; }
				// 接纳结果前再次核对共同截止时间与取消状态。
				const stopped = stopReason();
				if (stopped) { finish(stopped); return; }
				const vector = res.vectors[0];
				if (!vector || !vector.length
					|| (expectedDimensions !== undefined && vector.length !== expectedDimensions)
					|| [...vector].some(value => !Number.isFinite(value))) {
					finish({ status: 'error' });
					return;
				}
				finish({ status: 'used', vector });
			}, () => {
				if (settled) return;
				const stopped = stopReason();
				finish(stopped ?? { status: 'error' });
			});
		}, () => {
			if (settled) return;
			const stopped = stopReason();
			finish(stopped ?? { status: 'missing' });
		});
	}
	const result = await outcome;
	signal?.removeEventListener('abort', onAbort);
	if (timer) nodeClearTimeout(timer);
	return result;
}
