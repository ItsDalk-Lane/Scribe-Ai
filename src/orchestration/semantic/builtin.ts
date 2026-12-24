import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { clearTimeout, setTimeout } from 'node:timers';
import { join } from 'node:path';
import { createNodeFetch } from '../../communication/nodeFetch';
import { ensurePrivateStoredDirectory, openStoredFile, writeStoredFile } from '../storage/jsonFile';
import { scribeDataPaths } from '../storage/paths';

declare const __SCRIBE_TRANSFORMERS_WORKER__: string;
const revision = '75c43b069aac4d136ba6bc1122f995fedcfd2781';
const modelBase = 'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/' + revision + '/';
const runtimeBase = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.0-dev.20260914-8d85527a0/dist/';
export const builtinIdentity = 'transformers-4.3.2/bge-small-zh-v1.5/' + revision + '/q8-cls-v1';
export const artifacts = [
	{ name: 'runtime.wasm', size: 14264838, url: runtimeBase + 'ort-wasm-simd-threaded.wasm',
		hash: '06ba057753da3847e4c24f02d91ab133455b0817c69a44993a9a53a2146df9e3' },
	{ name: 'config.json', size: 716, url: modelBase + 'config.json',
		hash: 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f' },
	{ name: 'tokenizer.json', size: 439125, url: modelBase + 'tokenizer.json',
		hash: '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26' },
	{ name: 'tokenizer_config.json', size: 367, url: modelBase + 'tokenizer_config.json',
		hash: 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a' },
	{ name: 'onnx/model_quantized.onnx', size: 24010842, url: modelBase + 'onnx/model_quantized.onnx',
		hash: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc' },
];
type Artifact = typeof artifacts[number];
const total = artifacts.reduce((sum, file) => sum + file.size, 0);

function valid(file: Artifact, bytes: Uint8Array) {
	return bytes.byteLength === file.size && createHash('sha256').update(bytes).digest('hex') === file.hash;
}

export async function loadArtifact(dir: string, file: Artifact, fetcher: typeof fetch | undefined, signal: AbortSignal, report: (bytes: number) => void) {
	const path = join(dir, file.hash);
	const opened = await openStoredFile(path, true).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== 'ENOENT') throw error;
	});
	if (opened) {
		try {
			if (opened.stat.size === file.size) {
				const bytes = await opened.file.readFile();
				if (valid(file, bytes)) return new Uint8Array(bytes);
			}
		} finally { await opened.file.close(); }
	}
	if (!fetcher) throw new Error('Built-in embedding model is not installed.');
	report(0);
	let url = new URL(file.url);
	for (let i = 0; i < 6; i++) {
		const host = url.hostname;
		if (url.protocol !== 'https:' || url.username || url.password || url.port ||
			!(host === 'cdn.jsdelivr.net' || host === 'huggingface.co' || host.endsWith('.huggingface.co') || host.endsWith('.hf.co'))) {
			throw new Error('Invalid asset location.');
		}
		const response = await fetcher(url, { signal, redirect: 'manual', credentials: 'omit' });
		const location = response.headers.get('location');
		if (response.status >= 300 && response.status < 400 && location) {
			await response.body?.cancel();
			url = new URL(location, url);
			continue;
		}
		if (!response.body || response.status !== 200) {
			await response.body?.cancel();
			throw new Error('Download failed (' + response.status + ').');
		}
		const reader = response.body.getReader();
		const bytes = new Uint8Array(file.size);
		let offset = 0;
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				bytes.set(chunk.value, offset);
				offset += chunk.value.byteLength;
				report(offset);
			}
		} finally { await reader.cancel().catch(() => {}); }
		if (!valid(file, bytes)) throw new Error('Model integrity check failed.');
		await writeStoredFile(path, bytes, () => signal.throwIfAborted());
		return bytes;
	}
	throw new Error('Too many redirects.');
}

type Progress = { phase: 'checking' | 'download' | 'loading' | 'ready' | 'failed'; percent: number };
type Job = { id: number; signal: AbortSignal; input: string[]; resolve: (vectors: Float32Array[]) => void; reject: (error: Error) => void };

export class BuiltinEncoder {
	private loading?: Promise<void>;
	private controller = new AbortController();
	private worker?: Worker;
	private current?: Job;
	private queue: Job[] = [];
	private serial = 0;
	private deadline?: ReturnType<typeof setTimeout>;
	progress?: Progress;
	constructor(private root: string) {}

	private installation?: Promise<void>;
	private removing?: Promise<void>;
	installed?: boolean;

	private async cacheFolder() {
		const dir = scribeDataPaths(this.root).retrieval;
		await ensurePrivateStoredDirectory(dir);
		const cache = join(dir, 'models');
		await ensurePrivateStoredDirectory(cache);
		return cache;
	}

	async inspect() {
		if (this.removing) return false;
		if (this.installed !== undefined) return this.installed;
		const { signal } = this.controller;
		try {
			const cache = await this.cacheFolder();
			for (const file of artifacts) {
				signal.throwIfAborted();
				await loadArtifact(cache, file, undefined, signal, () => {});
			}
			if (!signal.aborted) this.installed = true;
		} catch {
			if (!signal.aborted && !this.installation) this.installed = false;
		}
		return Boolean(this.installed);
	}

	get downloading() { return Boolean(this.installation); }
	get uninstalling() { return Boolean(this.removing); }

	async install() {
		if (this.removing) await this.removing;
		if (this.installation) return this.installation;
		if (this.installed && this.worker) return;
		this.reset();
		const { signal } = this.controller;
		const work = this.start(true).catch((error: unknown) => {
			if (!signal.aborted) this.reset(new Error('Failed to install the built-in encoder.'));
			throw error;
		}).finally(() => { if (this.installation === work) this.installation = undefined; });
		this.installation = this.loading = work;
		return work;
	}

	async uninstall() {
		if (this.removing) return this.removing;
		const current = this.loading;
		this.reset();
		this.installed = false;
		const remove = async () => {
			await current?.catch(() => {});
			const cache = await this.cacheFolder();
			for (const file of artifacts) await unlink(join(cache, file.hash)).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== 'ENOENT') throw error;
			});
		};
		this.removing = remove().finally(() => { this.removing = undefined; });
		return this.removing;
	}

	private async start(download = false) {
		const signal = this.controller.signal;
		const cache = await this.cacheFolder();
		const fetcher = download ? createNodeFetch(undefined, { timeouts: { firstByteMs: 60_000 } }) : undefined;
		const files: Record<string, Uint8Array<ArrayBuffer>> = {};
		let complete = 0;
		this.progress = { phase: 'checking', percent: 0 };
		for (const file of artifacts) {
			signal.throwIfAborted();
			files[file.name] = await loadArtifact(cache, file, fetcher, AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
				bytes => { if (!signal.aborted) this.progress = { phase: 'download', percent: Math.floor((complete + bytes) / total * 100) }; });
			complete += file.size;
		}
		signal.throwIfAborted();
		this.installed = true;
		this.progress = { phase: 'loading', percent: 100 };
		const url = URL.createObjectURL(new Blob([__SCRIBE_TRANSFORMERS_WORKER__], { type: 'text/javascript' }));
		let worker: Worker;
		try { this.worker = worker = new Worker(url, { type: 'module', name: 'Scribe BGE' }); }
		finally { URL.revokeObjectURL(url); }
		await new Promise<void>((resolve, reject) => {
			const fail = () => {
				if (signal.aborted) return;
				const error = new Error('Local inference failed.');
				reject(error);
				this.reset(error);
			};
			this.deadline = setTimeout(fail, 60_000);
			signal.addEventListener('abort', () => reject(new Error('Encoder stopped.')), { once: true });
			worker.onerror = worker.onmessageerror = fail;
			worker.onmessage = ({ data }: MessageEvent<{ id: number; data?: Float32Array; failed?: string }>) => {
				if (signal.aborted) return;
				clearTimeout(this.deadline);
				if (data.failed) { fail(); return; }
				if (data.id === 0) {
					this.progress = { phase: 'ready', percent: 100 };
					resolve();
					return;
				}
				const job = this.current;
				const values = data.data;
				if (!job || job.id !== data.id || !values || values.length !== 512 * job.input.length) { fail(); return; }
				const rows = job.input.map((_, i) => values.slice(512 * i, 512 * (i + 1)));
				if (!rows.every(row => Math.abs(Math.hypot(...row) - 1) < 0.001)) { fail(); return; }
				this.current = undefined;
				job.resolve(rows);
				this.dispatch();
			};
			worker.postMessage({ id: 0, files }, Object.values(files).map(file => file.buffer));
		});
	}

	private dispatch() {
		if (this.current || !this.worker) return;
		let job = this.queue.shift();
		while (job?.signal.aborted) {
			job.reject(new Error('Embedding cancelled.'));
			job = this.queue.shift();
		}
		if (!job) return;
		this.current = job;
		this.deadline = setTimeout(() => this.reset(new Error('Local inference timeout.')), 60_000);
		this.worker.postMessage({ id: job.id, input: job.input });
	}

	async warm(signal: AbortSignal) {
		signal.throwIfAborted();
		if (this.removing || (this.installed === false && !this.installation)) throw new Error('Model not installed.');
		const controller = this.controller;
		this.loading ??= this.start().catch((error: unknown) => {
			if (!controller.signal.aborted) {
				this.installed = false;
				this.reset(new Error('Failed to initialize the built-in encoder.'));
			}
			throw error;
		});
		await this.loading;
		controller.signal.throwIfAborted();
		signal.throwIfAborted();
	}

	async embed(input: string[], signal: AbortSignal, priority = false) {
		if (!input.length || input.length > 8) throw new Error('Invalid local batch.');
		await this.warm(signal);
		return new Promise<Float32Array[]>((resolve, reject) => {
			const job = { id: ++this.serial, input, signal, resolve, reject };
			if (priority) this.queue.unshift(job);
			else this.queue.push(job);
			this.dispatch();
		});
	}

	reset(error?: Error) {
		this.controller.abort();
		this.controller = new AbortController();
		this.progress = error ? { phase: 'failed', percent: 0 } : undefined;
		clearTimeout(this.deadline);
		if (error) this.worker?.terminate();
		else this.worker?.postMessage({});
		this.worker = this.loading = undefined;
		for (const job of [...this.queue, this.current]) job?.reject(error ?? new Error('Encoder stopped.'));
		this.queue = [];
		this.current = undefined;
	}
}
