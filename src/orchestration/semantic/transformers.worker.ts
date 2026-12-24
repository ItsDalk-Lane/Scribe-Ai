import { env, pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';

// Only the host downloads artifacts. Model/config lookups can read these verified bytes and nothing else.
let encoder: FeatureExtractionPipeline | undefined;
async function initialize(files: Record<string, Uint8Array<ArrayBuffer>>) {
	env.allowRemoteModels = false;
	env.allowLocalModels = true;
	env.useBrowserCache = false;
	env.useWasmCache = false;
	env.useFS = false;
	env.useFSCache = false;
	env.localModelPath = '/model/';
	env.fetch = async input => {
		const key = new URL(input, 'https://local.invalid').pathname.replace(/^\/model\/bge\//u, '');
		const file = files[key];
		return file instanceof Uint8Array ? new Response(file, { headers: { 'content-length': String(file.byteLength) } })
			: new Response(null, { status: 404 });
	};
	Object.assign(env.backends.onnx.wasm!, { numThreads: 1, proxy: false, wasmPaths: undefined, wasmBinary: files['runtime.wasm'] });
	encoder = await pipeline('feature-extraction', 'bge', { device: 'wasm', dtype: 'q8', local_files_only: true });
	env.fetch = async () => new Response(null, { status: 404 });
}

type Command = { id: number; files?: Record<string, Uint8Array<ArrayBuffer>>; input?: string[] };
const host = self as unknown as { onmessage: (event: MessageEvent<Command>) => Promise<void>; postMessage: (value: unknown, transfer?: Transferable[]) => void; close(): void };
host.onmessage = async ({ data: { id, files, input } }) => {
	try {
		if (files) {
			await initialize(files);
			host.postMessage({ id });
		} else if (input && encoder) {
			// BGE uses the first token of the last hidden layer (CLS), followed by L2 normalization.
			const output = await encoder(input, { pooling: 'cls', normalize: true });
			const data = new Float32Array(output.data as Float32Array);
			output.dispose();
			host.postMessage({ id, data }, [data.buffer]);
		} else {
			await encoder?.dispose();
			host.close();
		}
	} catch (error) {
		host.postMessage({ id, failed: error instanceof Error ? error.name : 'Error' });
	}
};
