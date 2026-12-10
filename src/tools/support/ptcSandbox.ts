import { Buffer } from 'node:buffer';
import { setImmediate } from 'node:timers/promises';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, type QuickJSDeferredPromise } from 'quickjs-emscripten-core';

const maxCalls = 768;
const maxBytes = 8 * 1024 * 1024;
const maxOutput = 12_000;
let moduleLoading: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;

export async function runReadProgram(
	code: string,
	names: readonly string[],
	invoke: (calls: readonly { name: string; args: unknown }[], signal: AbortSignal) => Promise<object[]>,
	parent: AbortSignal,
	concurrency: number,
): Promise<{ output: unknown; calls: number }> {
	const signal = AbortSignal.any([parent, AbortSignal.timeout(60_000)]);
	const engine = await (moduleLoading ??= newQuickJSWASMModuleFromVariant(variant).catch((error: unknown) => {
		moduleLoading = undefined;
		throw error;
	}));
	signal.throwIfAborted();
	const vm = engine.newContext();
	const runtime = vm.runtime;
	const queue: { name: string; args: string; promise: QuickJSDeferredPromise }[] = [];
	let calls = 0, bytes = 0, cpu = 0, deadline = Infinity;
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
		if (exhausted) throw new Error('程序化取证达到执行上限，请缩小范围或减少回传内容。');
	};
	const slice = <T>(work: () => T): T => {
		check();
		const start = performance.now();
		deadline = start + Math.min(150, 2_000 - cpu);
		try { return work(); }
		finally {
			cpu += performance.now() - start;
			if (cpu >= 2_000) exhausted = true;
			deadline = Infinity;
		}
	};
	try {
		const bridge = vm.newFunction('callReadTool', (name, args) => {
			if (++calls > maxCalls || vm.typeof(name) !== 'string' || vm.typeof(args) !== 'string') {
				exhausted = true;
				return vm.undefined;
			}
			const raw = vm.getString(args);
			const tool = vm.getString(name);
			if (Buffer.byteLength(raw) > 16_000 || !names.includes(tool)) {
				return vm.newString('{"ok":false,"content":"工具或参数不可用。"}');
			}
			const promise = vm.newPromise();
			queue.push({ name: tool, args: raw, promise });
			return promise.handle;
		});
		const finish = vm.newFunction('finishReadProgram', (result, error) => {
			completed = true;
			if (vm.typeof(result) === 'string') output = vm.getString(result);
			if (error && vm.typeof(error) === 'string') failure = vm.getString(error).slice(0, 300);
			if (output && Buffer.byteLength(output) > maxOutput) { oversized = true; output = undefined; }
		});
		try {
			// Compile the wrapper before the guest and pass handles without exposing them on globalThis.
			const wrapper = slice(() => vm.evalCode(`(function () {
				const stringify = JSON.stringify, parse = JSON.parse;
				return (program, invoke, finish) => {
					const tools = Object.create(null);
					for (const name of ${JSON.stringify(names)}) {
						tools[name] = async args => parse(await invoke(name, stringify(args)));
					}
					if (tools.Read) {
						const read = tools.Read;
						const all = Promise.all.bind(Promise);
						tools.ReadMany = async input => {
							const requests = Array.isArray(input) ? input : input?.paths;
							if (!Array.isArray(requests) || requests.length > 128) {
								throw new Error('ReadMany 接受搜索返回的 {paths} 或不超过 128 项的路径数组。');
							}
							return all(requests.map(args => read(typeof args === 'string' ? {file_path: args} : args)));
						};
					}
					const runnable = Object.freeze(tools);
					program(runnable).then(value => {
						try { finish(stringify(value)); } catch { finish(undefined,'结果无法序列化为 JSON。'); }
					}, error => finish(undefined, String(error?.message ?? error).slice(0, 300)));
				};
			})()`));
			if (wrapper.error) { wrapper.error.dispose(); throw new Error('无法启动程序化取证。'); }
			try {
				const script = slice(() => vm.evalCode(`(async function(tools) { "use strict";\n${code}\n})`, 'read-program.js'));
				if (script.error) { script.error.dispose(); check(); throw new Error('脚本无法编译，请检查 JavaScript 语法。'); }
				try {
					const started = slice(() => vm.callFunction(wrapper.value, vm.undefined, script.value, bridge, finish));
					if (started.error) { started.error.dispose(); check(); throw new Error('脚本无法启动。'); }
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
					const replies = await invoke(batch.map(({ name, args }) => ({ name, args: JSON.parse(args) as unknown })), signal);
					const serialized = replies.map(reply => JSON.stringify(reply));
					bytes += serialized.reduce((total, raw) => total + Buffer.byteLength(raw), 0);
					exhausted ||= bytes > maxBytes || serialized.length !== batch.length;
					check();
					for (const [index, item] of batch.entries()) {
						vm.newString(serialized[index]!).consume(value => item.promise.resolve(value));
					}
				} finally {
					for (const { promise } of batch) promise.dispose();
				}
			}
			const jobs = slice(() => runtime.executePendingJobs(64));
			if (jobs.error) { jobs.error.dispose(); check(); throw new Error('脚本运行失败。'); }
			if (!completed && !queue.length && jobs.value === 0) throw new Error('脚本未返回结果，请等待工具调用完成后返回。');
			if (!completed) await setImmediate();
		}
		check();
		if (failure) throw new Error(`程序化取证：${failure}`);
		if (queue.length) throw new Error('仍有工具调用未完成。请用 await 等待后再 return。');
		if (oversized) throw new Error('脚本输出超过 12 KB。请减少结论和引用参数的重复内容。');
		if (output === undefined) throw new Error('脚本没有返回值。请用 return {result:结论,citations:出处} 显式返回。');
		return { output: JSON.parse(output) as unknown, calls };
	} finally {
		for (const { promise } of queue) promise.dispose();
		vm.dispose();
	}
}
