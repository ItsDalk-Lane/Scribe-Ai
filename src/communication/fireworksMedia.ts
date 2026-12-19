import type { MediaAdapter, MediaCall, MediaField } from './mediaApi';
import { imageBytesResult, mediaReplyBytes, mediaSource, postMedia, seedField, sourceBlob } from './gatewayMediaFiles';

// The original public SDXL endpoints are distinct from the retired FLUX workflows.
// https://fireworks.ai/blog/sdxl-ssd-1b-image-to-image-controlnet
const root = 'https://api.fireworks.ai/inference/v1/image_generation';
const sdxl = 'accounts/fireworks/models/stable-diffusion-xl-1024-v1-0';
const playground = 'accounts/fireworks/models/playground-v2-1024px-aesthetic';
const common: readonly MediaField[] = [
	{ key: 'size', label: ['Dimensions (pixels)', '输出尺寸（像素）', '輸出尺寸（像素）'],
		choices: ['1024x1024', '1152x896', '896x1152', '1216x832', '832x1216', '1344x768', '768x1344', '1536x640', '640x1536'] },
	{ key: 'format', label: ['Output format', '输出格式', '輸出格式'], choices: ['png', 'jpeg'], default: 'png' },
	{ key: 'cfg_scale', label: ['Guidance scale', '提示词引导强度', '提示詞引導強度'], type: 'number', min: 0, max: 35 },
	{ key: 'steps', label: ['Sampling steps', '采样步数', '採樣步數'], type: 'number', min: 1, max: 150 },
	{ key: 'negative_prompt', label: ['Negative prompt', '负向提示词', '負向提示詞'], type: 'string' }, seedField,
];

async function image(ctx: MediaCall, edit = false) {
	const { format, size, ...fields } = ctx.options;
	const [width, height] = typeof size === 'string' ? size.split('x').map(Number) : [];
	const params = { prompt: ctx.prompt, ...fields, ...(width && height && { width, height }), samples: 1 };
	let body: FormData | object = params;
	if (edit) {
		const source = mediaSource(ctx);
		const form = new FormData();
		for (const [key, value] of Object.entries(params)) form.set(key, String(value));
		form.set('init_image_mode', 'IMAGE_STRENGTH');
		form.set('init_image', sourceBlob(source), source.filename);
		body = form;
	}
	const response = await postMedia(ctx, body, { Accept: format === 'jpeg' ? 'image/jpeg' : 'image/png' });
	if (response.headers.get('finish-reason') === 'CONTENT_FILTERED') {
		await response.body?.cancel().catch(() => {});
		throw new Error('Fireworks returned no image to save.');
	}
	return imageBytesResult((await mediaReplyBytes(response, format === 'jpeg' ? 'jpg' : 'png', ctx.signal)).bytes);
}

export const fireworksMedia: readonly MediaAdapter[] = [
	{ providerId: 'fireworks', operation: 'image', models: [sdxl, playground], endpoint: ({ model }) => `${root}/${model}`, fields: common, run: image },
	{ providerId: 'fireworks', operation: 'image-edit', models: [sdxl], endpoint: ({ model }) => `${root}/${model}/image_to_image`,
		fields: [...common, { key: 'image_strength', label: ['Source image strength', '原图保留强度', '原圖保留強度'], type: 'number', min: 0, max: 1, default: 0.35 }],
		input: 'image', run: (ctx) => image(ctx, true) },
];
