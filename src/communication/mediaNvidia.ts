import { mediaDataUrl, mediaJson } from './mediaApi';
import type { MediaAdapter, MediaCall, MediaField } from './mediaApi';
import { mediaBase64, mediaProperty, mediaSource } from './mediaDirectHttp';

const endpoint = () => 'https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano';
const imageProfile = 'nvidia/cosmos3-nano-image';
const videoProfile = 'nvidia/cosmos3-nano-video';

const sampling: readonly MediaField[] = [
	{ key: 'resolution', label: ['Resolution and aspect ratio', '分辨率和画幅', '解析度和畫幅'],
		choices: ['256', '480', '720'].flatMap((tier) => ['16_9', '1_1', '9_16', '4_3', '3_4'].map((ratio) => `${tier}_${ratio}`)) },
	{ key: 'negative_prompt', label: ['Negative prompt', '排除提示', '排除提示'], type: 'string' },
	{ key: 'seed', label: ['Generation seed', '生成种子', '生成種子'], type: 'number', min: 0, max: 4294967295 },
	{ key: 'guidance_scale', label: ['Prompt guidance scale', '提示词引导强度', '提示詞引導強度'], type: 'number', min: 1, max: 7 },
	{ key: 'num_inference_steps', label: ['Inference steps', '推理步数', '推理步數'], type: 'number', min: 1, max: 100 },
];
const videoFields: readonly MediaField[] = [...sampling,
	{ key: 'num_frames', label: ['Output frame count', '输出帧数', '輸出影格數'], type: 'number', min: 25, max: 397 },
	{ key: 'fps', label: ['Frames per second', '每秒帧数', '每秒影格數'], type: 'number', min: 1, max: 60 },
];

async function cosmos(ctx: MediaCall, mode: 'text2image' | 'text2video' | 'image2video' | 'video2video') {
	const { resolution, num_frames, seed, num_inference_steps } = ctx.options;
	const maxFrames = typeof resolution === 'string' && resolution.startsWith('256') ? 397
		: typeof resolution === 'string' && resolution.startsWith('480') ? 297 : 197;
	if (typeof num_frames === 'number' && (!Number.isInteger(num_frames) || num_frames > maxFrames)) {
		throw new Error(`At this resolution the frame count must be an integer from 25 to ${maxFrames}.`);
	}
	if ([seed, num_inference_steps].some((value) => value !== undefined && !Number.isInteger(value))) {
		throw new Error('Seed and inference step count must be integers.');
	}
	const source = mode === 'image2video' || mode === 'video2video' ? mediaSource(ctx) : undefined;
	const reply = await mediaJson(ctx, ctx.endpoint, {
		model_mode: mode, prompt: ctx.prompt, ...ctx.options,
		...(source && { input_reference: mediaDataUrl(source) }),
	});
	const image = mode === 'text2image';
	return { bytes: mediaBase64(mediaProperty(reply, image ? 'b64_image' : 'b64_video')), extension: image ? 'jpg' as const : 'mp4' as const };
}

export const nvidiaMedia: readonly MediaAdapter[] = [
	{ providerId: 'nvidia', operation: 'image', models: [imageProfile], endpoint, fields: sampling,
		run: (ctx) => cosmos(ctx, 'text2image') },
	{ providerId: 'nvidia', operation: 'video', models: [videoProfile], input: 'image', endpoint, fields: videoFields,
		run: (ctx) => cosmos(ctx, ctx.source ? 'image2video' : 'text2video') },
	{ providerId: 'nvidia', operation: 'video-edit', models: [videoProfile], input: 'video', endpoint,
		fields: [...videoFields, { key: 'condition_video_keep', label: ['Keep source video portion', '保留原视频片段', '保留原影片片段'], choices: ['first', 'last'] }],
		run: (ctx) => cosmos(ctx, 'video2video') },
];
