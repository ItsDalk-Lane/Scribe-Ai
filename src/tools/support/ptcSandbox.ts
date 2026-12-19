import { Buffer } from 'node:buffer';
import { setImmediate } from 'node:timers/promises';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSDeferredPromise } from 'quickjs-emscripten-core';
import { isDeepStrictEqual } from 'node:util';
import { calculationMethods, type CalculationMethod } from './calculationCapabilities';
import { calculationSource } from './calculationSource';
import { ToolDeadline } from './toolDeadline';

export const maxProgramCalls = 768;
const maxBytes = 8 * 1024 * 1024;
const maxOutput = 12_000;
let moduleLoading: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;

// 批量读取原本始终占据这几行。无读取权限时只保留换行，兼容脚本能看到的错误堆栈。
function toolSource(enabled: boolean, source: string) {
	return enabled ? source : source.replace(/[^\n]+/g, '');
}

// 在沙箱里复用同一次遍历。只认逐行、每文件唯一的精确字段，拒绝猜测单位、重复值和精度。
const integerStats = String.raw`
	tools.IntegerStats = async ({field, ...input}) => {
		if (typeof field !== 'string' || !field.trim() || field !== field.trim() || /[\r\n]/.test(field))
			throw new Error('IntegerStats requires a literal field name.');
		let files = 0, matched = 0, sum = 0, min = null, max = null;
		let minFiles = [], maxFiles = [];
		const exceptions = [];
		for await (const file of tools.TextFiles(input)) {
			files++;
			const values = [];
			for (const line of file.lines) {
				const text = line.text.trim();
				if (!text.startsWith(field)) continue;
				const suffix = text.slice(field.length);
				if (suffix && !/^[\s:：=]/.test(suffix)) continue;
				const value = suffix.trim().replace(/^[:：=]\s*/, '');
				values.push(/^[+-]?\d+$/.test(value) ? Number(value) : NaN);
			}
			if (values.length !== 1 || !Number.isSafeInteger(values[0])) {
				if (exceptions.length < 8) exceptions.push({path:file.path, reason:!values.length?'missing':values.length>1?'duplicate':'invalid'});
				continue;
			}
			const n = values[0];
			matched++;
			sum += n;
			if (!Number.isSafeInteger(sum)) throw new Error('Unsafe integer sum. Use exact arithmetic.');
			if (min === null || n < min) { min = n; minFiles = []; }
			if (max === null || n > max) { max = n; maxFiles = []; }
			if (n === min) minFiles.push(file.path);
			if (n === max) maxFiles.push(file.path);
		}
		return {field, files, matched, complete:files > 0 && matched === files,
			excluded:files-matched, exceptions, sum, min, minFiles, max, maxFiles};
	};
`;

export class CalculationError extends Error {}
export class UnstableCalculationError extends CalculationError {}

export interface CalculationInput { path?: string; pattern?: string; paths?: string[] }
type InvokeReads = (calls: readonly { name: string; args: unknown }[], signal: AbortSignal) => Promise<object[]>;
type ResponseRecord = { name: string; args: string; raw: string };
type Replay = { input: CalculationInput; responses: ResponseRecord[]; reverse: boolean };
type ProgramResult = { output: unknown; calls: number; assertions: number; priorities: number; used: number; keyTypeConflict: boolean };

export async function runReadProgram(
	code: string,
	names: readonly string[],
	invoke: InvokeReads,
	parent: AbortSignal,
	concurrency: number,
	input?: CalculationInput,
): Promise<{ output: unknown; calls: number; calculation?: { passes: number; assertions: number; priorities?: number; used?: CalculationMethod[]; keyTypeConflict?: true; orderStable?: true } }> {
	if (input && (!names.includes('TextFiles') || !names.includes('ReadData'))) throw new Error('Dataset unavailable for this run.');
	const timeout = new ToolDeadline(parent, 60_000);
	const budget = { cpu: 0 };
	try {
		const replay: Replay | undefined = input && { input, responses: [], reverse: false };
		const first = await evaluate(code, names, invoke, timeout.signal, concurrency, budget, replay);
		const { output, calls, assertions } = first;
		if (!replay) return { output, calls };
		const used = calculationMethods.filter((_, i) => first.used & (1 << i));
		const checks = { assertions, ...(first.keyTypeConflict && { keyTypeConflict: true as const }), ...(used.length && { used }), ...(first.priorities > 0 && { priorities: first.priorities }) };
		if (replay.responses.filter(r => r.name === 'ReadData').length < 2) {
			return { output, calls, calculation: { passes: 1, ...checks } };
		}
		// 新的隔离环境复算。复用已授权的固定输入，不再调用工具，和首遍共用 CPU、内存上限与总时限。
		replay.reverse = true;
		const second = await evaluate(code, names, invoke, timeout.signal, concurrency, budget, replay);
		if (assertions !== second.assertions || first.priorities !== second.priorities || !isDeepStrictEqual(output, second.output)) {
			throw new UnstableCalculationError('Results differ with reversed file order. No answer accepted. Keep source. Build all prerequisites and sort merged inputs before processing them. Sort output lists explicitly. Retry the calculation directly.');
		}
		return { output, calls, calculation: { passes: 2, ...checks, ...(second.keyTypeConflict && { keyTypeConflict: true }), orderStable: true } };
	} catch (error) {
		timeout.abort(error);
		throw error;
	} finally { timeout.clear(); }
}

async function evaluate(code: string, names: readonly string[], invoke: InvokeReads, signal: AbortSignal,
	concurrency: number, budget: { cpu: number }, replay?: Replay): Promise<ProgramResult> {
	let cursor = 0, assertions = 0, priorities = 0, used = 0, keyTypeConflict = false;
	let contextToDispose: QuickJSContext | undefined;
	const queue: { name: string; args: string; promise: QuickJSDeferredPromise }[] = [];
	try {
		const engine = await (moduleLoading ??= newQuickJSWASMModuleFromVariant(variant).catch((error: unknown) => {
			moduleLoading = undefined;
			throw error;
		}));
		signal.throwIfAborted();
		const vm = engine.newContext();
		contextToDispose = vm;
		const runtime = vm.runtime;
		let calls = 0, bytes = 0, deadline = Infinity;
		let exhausted = false, completed = false, oversized = false;
		let output: string | undefined;
		let failure: string | undefined;
		runtime.setMemoryLimit(32 * 1024 * 1024);
		runtime.setMaxStackSize(256 * 1024);
		runtime.setInterruptHandler(() => {
			if (performance.now() >= deadline) exhausted = true;
			return exhausted || signal.aborted;
		});
		const check = () => {
			signal.throwIfAborted();
			if (exhausted) throw new Error('Evidence collection reached its execution limit. Narrow the scope or return less data.');
		};
		const slice = <T>(work: () => T): T => {
			check();
			const start = performance.now();
			deadline = start + Math.min(150, 2_000 - budget.cpu);
			try { return work(); }
			finally {
				budget.cpu += performance.now() - start;
				if (budget.cpu >= 2_000) exhausted = true;
				deadline = Infinity;
			}
		};
		const bridge = vm.newFunction('callReadTool', (name, args) => {
			if (++calls > maxProgramCalls || vm.typeof(name) !== 'string' || vm.typeof(args) !== 'string') {
				exhausted = true;
				return vm.undefined;
			}
			const raw = vm.getString(args);
			const tool = vm.getString(name);
			if (Buffer.byteLength(raw) > 16_000 || !names.includes(tool)) {
				return vm.newString('{"ok":false,"content":"Tool or arguments unavailable."}');
			}
			const promise = vm.newPromise();
			queue.push({ name: tool, args: raw, promise });
			return promise.handle;
		});
		const finish = vm.newFunction('finishReadProgram', (result, error, checked, ranked, methods, conflict) => {
			keyTypeConflict = !!conflict && vm.typeof(conflict) === 'number' && vm.getNumber(conflict) === 1;
			completed = true;
			if (checked && vm.typeof(checked) === 'number') assertions = vm.getNumber(checked);
			if (methods && vm.typeof(methods) === 'number') used = vm.getNumber(methods);
			if (ranked && vm.typeof(ranked) === 'number') priorities = vm.getNumber(ranked);
			if (vm.typeof(result) === 'string') output = vm.getString(result);
			if (error && vm.typeof(error) === 'string') failure = vm.getString(error).slice(0, 300);
			if (output && Buffer.byteLength(output) > maxOutput) { oversized = true; output = undefined; }
		});
		try {
			// 由宿主按本次权限选择固定源码，不依赖对脚本文本的猜测。先编译工具，避免句柄暴露在全局。
			const wrapper = slice(() => vm.evalCode(`(function () {
				const stringify = JSON.stringify, parse = JSON.parse;
				return (program, invoke, finish) => {
					let flatten;
					const tools = Object.create(null);
					for (const name of ${JSON.stringify(names)}) {
						tools[name] = async args => parse(await invoke(name, stringify(args)));
					}${names.includes('SearchPages') ? `
					{
						const query = tools.SearchPages;
						tools.SearchPages = async function* (input) {
							if (input?.offset !== undefined) throw new Error('SearchPages starts at page one and paginates automatically.');
							let offset = 0;
							do {
								const page = await query({...input, offset});
								if (!page.ok) throw new Error(page.content);
								offset = page.nextOffset;
								yield page;
							} while (offset !== undefined);
						};
					}` : ''}
					${toolSource(names.includes('Read'), `{
						const read = tools.Read;
						const all = Promise.all.bind(Promise);
						tools.ReadMany = async input => {
							const requests = Array.isArray(input) ? input : input?.paths;
							if (!Array.isArray(requests) || requests.length > 128) {
								throw new Error('ReadMany accepts {paths} from search or an array of up to 128 paths.');
							}
							const result = await all(requests.map(args => read(typeof args === 'string' ? {file_path: args} : args)));
							for (const row of result) if (row.ok && row.lines) row.text = row.lines.map(l=>l.text).join('\\n');
							return result;
						};
					}`)}
					${toolSource(names.includes('TextFiles'), `{
						const list = tools.Glob, read = tools.ReadMany;
						const pages = async function* (input) {
							if (!input || typeof input.pattern !== 'string' || input.offset !== undefined || input.limit !== undefined || input.type !== undefined)
								throw new Error('Pass {pattern,path?}; pagination is automatic.');
							let offset = 0;
							const seen = new Set();
							do {
								const page = await list({...input, limit:32, offset});
								if (!page.ok || page.partial || !Array.isArray(page.paths)) throw new Error('Incomplete file listing. Narrow the scope.');
								for (const path of page.paths) {
									if (seen.has(path)) throw new Error('File listing changed during pagination. Recheck the scope.');
									seen.add(path);
								}
								yield page.paths;
								offset = page.nextOffset;
							} while (offset !== undefined);
						};
						tools.TextFiles = async function* (input) {
							for await (const paths of pages(input?.path ? {pattern:'*', ...input} : input)) {
								for (const file of await read(paths)) {
									if (!file.ok || file.partial || file.nextOffset !== undefined) throw new Error('Incomplete text. Use Read with offset for long files.');
									yield {path:file.path, source:file.source, lines:file.lines, text:file.text};
								}
							}
						};
						const structured = tools.ReadData;
						const keyOf = key => key.normalize('NFKC').toLowerCase().replace(/[ _-]/g,'');
						tools.field = (record, ...aliases) => {
							if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
							const wanted = new Set(aliases.flat().map(keyOf));
							const keys = Object.keys(record).filter(k=>wanted.has(keyOf(k)));
							if (keys.length > 1) throw new Error('Ambiguous field aliases. Select one exact key.');
							return keys.length ? record[keys[0]] : undefined;
						};
						flatten = (values, ...fields) => {
							if (!Array.isArray(values) || !fields.length || fields.some(key=>typeof key !== 'string'))
								throw new Error('Use items(array, ...fieldNames).');
							for (const key of fields) {
								const next = [];
								for (const value of values) {
									if (!value || typeof value !== 'object' || !Object.hasOwn(value, key))
										throw new Error('Missing field in items path: ' + key);
									const item = value[key];
									if (Array.isArray(item)) for (const child of item) next.push(child);
									else next.push(item);
								}
								values = next;
							}
							return values;
						};
						tools.items = (rows, ...fields) => flatten(rows.map(row => row.value), ...fields);
						delete tools.ReadData;
						tools.Dataset = async input => {
							const rows = [], issues = [], files = [];
							const collect = async paths => {
								const batch = await Promise.all(paths.map(file_path => structured({file_path})));
								for (const file of batch) {
									if (!file.ok) throw new Error(file.content);
									const {path, source, format} = file;
									files.push({path, source, format, rowCount:file.rows.length, issueCount:file.issues.length});
									for (const row of file.rows) rows.push({path, source, format, ...row});
									for (const issue of file.issues) issues.push({path, source, ...issue});
								}
							};
							if (input?.paths !== undefined) {
								if (Object.keys(input).length !== 1 || !Array.isArray(input.paths) || !input.paths.length || input.paths.length > 128 ||
									input.paths.some(p => typeof p !== 'string' || !p.trim()) || new Set(input.paths).size !== input.paths.length)
									throw new Error('Use {paths:[...]} with 1-128 distinct paths or {path,pattern?}.');
								await collect(input.paths);
							} else {
								if (typeof input?.path !== 'string' || !input.path.trim()) throw new Error('Dataset requires an explicit path or paths.');
								for await (const paths of pages({pattern:'*', ...input})) await collect(paths);
							}
							const byFormat = Object.create(null);
							for (const row of rows) (byFormat[row.format] ??= []).push(row);
							// 反向索引在脚本内可迭代。整个索引进入结果时只传数量，避免重复交付所有记录。
							Object.defineProperty(byFormat, 'toJSON', { value: () => ({
								rowCounts: Object.fromEntries(Object.entries(byFormat).map(([format, group]) => [format, group.length]))
							}) });
							return {rows, issues, files, byFormat};
						};
						${integerStats}
					}`)}
					${toolSource(names.includes('ConversationPages'), `{
						const query = tools.ConversationPages;
						tools.ConversationPages = async function* (input = {}) {
							if (input.cursor !== undefined) throw new Error('ConversationPages handles pagination.');
							let cursor;
							do {
								const page = await query({...input, cursor});
								if (!page.ok) throw new Error(page.content);
								cursor = page.nextCursor;
								yield page;
							} while (cursor !== undefined);
						};
					}`)}
					const runnable = Object.freeze(tools);
					const fail = error => finish(undefined, String(error?.message ?? error).slice(0, 300));
					${replay ? `
						${calculationSource}
						runnable.Dataset(parse(${JSON.stringify(JSON.stringify(replay.input))}))
							.then(dataset => calculate(dataset, ${replay.reverse}))
							.then(({encoded,checks,priorities,used,keyTypeConflict}) => finish(encoded,undefined,checks,priorities,used,+keyTypeConflict), fail);
					` : `
						program(runnable).then(value => {
							try { finish(stringify(value)); } catch { finish(undefined,'Cannot serialize result as JSON.'); }
						}, fail);
					`}
				};
			})()`));
			if (wrapper.error) { wrapper.error.dispose(); throw new Error('Cannot start programmatic collection.'); }
			try {
				// 具名计算方法放在脚本外层的词法作用域中。局部声明可正常覆盖，手动 I/O 模式不注入名称。
				const body = `(async function(${replay ? 'data' : 'tools'}) { "use strict";\n${code}\n})`;
				const source = replay ? `(function(data) { "use strict"; const {${calculationMethods.join(',')}} = data; return ${body}(data); })` : body;
				const script = slice(() => vm.evalCode(source, 'read-program.js'));
				if (script.error) { script.error.dispose(); check(); throw new Error('Compilation failed. Check JavaScript syntax.'); }
				try {
					const started = slice(() => vm.callFunction(wrapper.value, vm.undefined, script.value, bridge, finish));
					if (started.error) { started.error.dispose(); check(); throw new Error('Script could not start.'); }
					started.value.dispose();
				} finally { script.value.dispose(); }
			} finally { wrapper.value.dispose(); }
		} finally {
			bridge.dispose();
			finish.dispose();
		}
		while (!completed) {
			check();
			const batch = queue.splice(0, concurrency);
			if (batch.length) {
				try {
					const replies = replay?.reverse ? undefined
						: await invoke(batch.map(({ name, args }) => ({ name, args: JSON.parse(args) as unknown })), signal);
					exhausted ||= Boolean(replies && replies.length !== batch.length);
					check();
					// 执行下一轮沙盒任务前只逐条编码、交付。本批超限时不再执行任何脚本回调。
					for (const [index, item] of batch.entries()) {
						const { name, args } = item;
						let raw: string;
						if (replay?.reverse) {
							const saved = replay.responses[cursor++];
							if (!saved || saved.name !== name || saved.args !== args) throw new Error('Input replay mismatch.');
							raw = saved.raw;
						} else {
							raw = JSON.stringify(replies![index]);
							replay?.responses.push({ name, args, raw });
						}
						bytes += Buffer.byteLength(raw);
						exhausted ||= bytes > maxBytes;
						check();
						vm.newString(raw).consume(value => item.promise.resolve(value));
					}
				} finally {
					for (const { promise } of batch) promise.dispose();
				}
			}
			const jobs = slice(() => runtime.executePendingJobs(64));
			if (jobs.error) { jobs.error.dispose(); check(); throw new Error('Script failed.'); }
			if (!completed && !queue.length && jobs.value === 0) throw new Error('Script returned no result. Wait for tool calls before returning.');
			if (!completed) await setImmediate();
		}
		check();
		if (failure) {
			const message = `Programmatic collection: ${failure}`;
			throw replay ? new CalculationError(message) : new Error(message);
		}
		if (queue.length) throw new Error('Outstanding tool calls. Use await before return.');
		if (oversized) throw new Error('Script output exceeds 12 KB. Reduce duplication between conclusions and citations.');
		if (output === undefined) throw new Error('No return value. Explicitly return {result:conclusion,citations:sources}.');
		if (replay?.reverse && cursor !== replay.responses.length) throw new Error('Incomplete input replay.');
		return { output: JSON.parse(output) as unknown, calls, assertions, priorities, used, keyTypeConflict };
	} finally {
		for (const { promise } of queue) promise.dispose();
		contextToDispose?.dispose();
	}
}
