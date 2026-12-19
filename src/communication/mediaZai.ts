import { mediaDataUrl, mediaJson, responseBytes, type MediaAdapter, type MediaField, type MediaResult } from './mediaApi';

const endpoints = {
	'zai-payg': 'https://api.z.ai/api/paas/v4',
	'zai-payg-cn': 'https://open.bigmodel.cn/api/paas/v4',
};
const videoFields = [
	{ key: 'quality', label: ['Generation mode', '生成模式', '生成模式'], choices: ['speed', 'quality'], default: 'speed' },
	{ key: 'size', label: ['Video resolution', '视频分辨率', '影片解析度'], choices: ['1280x720', '720x1280', '1024x1024', '1920x1080', '1080x1920', '2048x1080', '3840x2160'] },
	{ key: 'fps', label: ['Frame rate', '帧率', '影格率'], choices: [30, 60], default: 30 },
	{ key: 'duration', label: ['Duration (seconds)', '时长（秒）', '時長（秒）'], choices: [5, 10], default: 5 },
	{ key: 'with_audio', label: ['Generate video audio', '生成视频配音', '生成影片配音'], type: 'boolean', default: false },
] satisfies MediaField[];

const imageFields = [
	{ key: 'size', label: ['Image size (width x height)', '图片尺寸（宽x高）', '圖片尺寸（寬x高）'], type: 'string', default: '1280x1280' },
	{ key: 'quality', label: ['Quality', '画质', '畫質'], choices: ['hd', 'standard'], default: 'hd' },
] satisfies MediaField[];

const speechFields = [
	{ key: 'voice', label: ['Voice ID', '音色 ID', '音色 ID'], type: 'string', default: 'tongtong' },
	{ key: 'response_format', label: ['Audio format', '音频格式', '音訊格式'], choices: ['wav', 'pcm'], default: 'wav' },
	{ key: 'speed', label: ['Speaking speed', '语速倍数', '語速倍數'], type: 'number', min: 0.5, max: 2, default: 1 },
	{ key: 'volume', label: ['Voice volume', '音量倍数', '音量倍數'], type: 'number', min: 0.01, max: 10, default: 1 },
	{ key: 'watermark_enabled', label: ['Add an audio watermark', '添加音频水印', '新增音訊水印'], type: 'boolean', default: true },
] satisfies MediaField[];

export const zaiMedia: readonly MediaAdapter[] = Object.entries(endpoints).flatMap(([providerId, base]) => {
	const speech: MediaAdapter = {
		providerId, operation: 'speech-synthesis', models: ['glm-tts'], endpoint: () => base + '/audio/speech', fields: speechFields,
		async run(ctx) {
			const { voice = 'tongtong', response_format, speed, volume, watermark_enabled } = ctx.options;
			const extension = response_format === 'pcm' ? 'pcm' : 'wav';
			const response = await ctx.fetch(ctx.endpoint, {
				method: 'POST', signal: ctx.signal, redirect: 'error',
				headers: { Authorization: 'Bearer ' + ctx.key, 'Content-Type': 'application/json' },
				body: JSON.stringify({ model: ctx.model, input: ctx.prompt, voice, response_format: extension, speed, volume, watermark_enabled, stream: false }),
			});
			const bytes = await responseBytes(response, 32 * 1024 * 1024, ctx.signal);
			return { bytes, extension, ...(extension === 'pcm' && { sampleRate: 24000 }) };
		},
	};
	return [
		{
			providerId, operation: 'image', models: ['glm-image'], endpoint: () => base + '/images/generations', fields: imageFields,
			async run(ctx) {
				const { size, quality } = ctx.options;
				if (size !== undefined) {
					const match = typeof size === 'string' && /^(\d{4})x(\d{4})$/u.exec(size);
					if (!match || [Number(match[1]), Number(match[2])].some((dimension) => dimension < 1024 || dimension > 2048 || dimension % 32 !== 0)) {
						throw new Error('Zhipu image dimensions must use widthxheight, each a multiple of 32 from 1024 to 2048 pixels.');
					}
				}
				const result = await mediaJson<{ data?: { url?: string }[] }>(ctx, ctx.endpoint, { model: ctx.model, prompt: ctx.prompt, size, quality });
				const url = result.data?.[0]?.url;
				if (typeof url !== 'string' || !url) throw new Error('Zhipu returned no image download URL.');
				return { url, extension: /\.jpe?g$/iu.test(URL.parse(url)?.pathname ?? '') ? 'jpg' : 'png' };
			},
		},
		{
			providerId, operation: 'video', models: ['cogvideox-3'], endpoint: () => base + '/videos/generations', fields: videoFields, input: 'image',
			async run(ctx) {
				if (ctx.source && (!['image/png', 'image/jpeg'].includes(ctx.source.mimeType) || ctx.source.bytes.byteLength > 5_000_000)) {
					throw new Error('Zhipu video generation accepts PNG or JPEG up to 5 MB.');
				}
				const result = await mediaJson<{ id?: string }>(ctx, ctx.endpoint, {
					model: ctx.model, prompt: ctx.prompt, ...ctx.options, ...(ctx.source && { image_url: [mediaDataUrl(ctx.source)] }),
				});
				if (typeof result.id !== 'string' || !result.id) throw new Error('Zhipu returned no video job ID.');
				return { id: result.id };
			},
			async poll(ctx, id) {
				const result = await mediaJson<{ task_status?: string; video_result?: { url?: string }[] }>(ctx, base + '/async-result/' + encodeURIComponent(id));
				if (result.task_status === 'PROCESSING') return { status: 'running' };
				if (result.task_status === 'FAIL') return { status: 'failed' };
				const url = result.video_result?.[0]?.url;
				if (result.task_status === 'SUCCESS' && typeof url === 'string' && url) return { status: 'succeeded', result: { url, extension: 'mp4' } };
				throw new Error('Zhipu returned no recognized job status or video URL.');
			},
		},
		...(providerId === 'zai-payg-cn' ? [speech] : []),
		{
			providerId, operation: 'speech-recognition', models: ['glm-asr-2512'], input: 'audio', endpoint: () => base + '/audio/transcriptions',
			fields: [{ key: 'prompt', label: ['Transcription reference context', '转写参考上下文', '轉寫參考上下文'], type: 'string' }],
			async run(ctx): Promise<MediaResult> {
				const { source } = ctx;
				if (!source || !['audio/wav', 'audio/mpeg'].includes(source.mimeType) || source.bytes.byteLength > 25_000_000) {
					throw new Error('Zhipu transcription accepts WAV or MP3 up to 25 MB.');
				}
				const form = new FormData();
				form.set('model', ctx.model);
				form.set('file', new Blob([new Uint8Array(source.bytes)], { type: source.mimeType }), source.filename);
				if (typeof ctx.options.prompt === 'string') form.set('prompt', ctx.options.prompt);
				const response = await ctx.fetch(ctx.endpoint, {
					method: 'POST', signal: ctx.signal, redirect: 'error', body: form, headers: { Authorization: 'Bearer ' + ctx.key },
				});
				const reply = JSON.parse((await responseBytes(response, 4 * 1024 * 1024, ctx.signal)).toString('utf8')) as { text?: string };
				if (typeof reply.text !== 'string') throw new Error('Zhipu returned no transcript.');
				return { text: reply.text };
			},
		},
	] satisfies MediaAdapter[];
});
