import { Buffer } from 'node:buffer';
import { mediaDataUrl, mediaJson, type MediaAdapter, type MediaField } from './mediaApi';

const mimoProducts = [
	['xiaomi', 'api.xiaomimimo.com'],
	['xiaomi-token-plan-cn', 'token-plan-cn.xiaomimimo.com'],
	['xiaomi-token-plan-sgp', 'token-plan-sgp.xiaomimimo.com'],
	['xiaomi-token-plan-ams', 'token-plan-ams.xiaomimimo.com'],
] as const;

const formatField: MediaField = { key: 'format', label: ['Audio format', '音频格式', '音訊格式'], choices: ['wav', 'mp3'], default: 'wav' };
const styleField: MediaField = { key: 'style', label: ['Speaking style', '朗读风格', '朗讀風格'], type: 'string' };
const voiceField: MediaField = { key: 'voice', label: ['Built-in voice', '内置音色', '內建音色'],
	choices: ['mimo_default', '冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean'], default: 'mimo_default' };

interface MimoReply {
	choices?: { message?: { content?: string; audio?: { data?: string } } }[];
}

export const mimoMedia: readonly MediaAdapter[] = mimoProducts.flatMap(([providerId, host]) => {
	const endpoint = () => 'https://' + host + '/v1/chat/completions';
	const synthesize = (mode: 'basic' | 'design' | 'clone'): MediaAdapter => ({
		providerId, operation: 'speech-synthesis', endpoint,
		models: [mode === 'design' ? 'mimo-v2.5-tts-voicedesign' : mode === 'clone' ? 'mimo-v2.5-tts-voiceclone' : 'mimo-v2.5-tts'],
		input: mode === 'clone' ? 'audio' : undefined,
		fields: mode === 'basic' ? [formatField, voiceField, styleField] : mode === 'design'
			? [formatField, { ...styleField, label: ['Voice design description', '音色设计描述', '音色設計描述'], required: true }] : [formatField],
		async run(ctx) {
			const { voice = 'mimo_default', style } = ctx.options;
			const format = ctx.options.format === 'mp3' ? 'mp3' : 'wav';
			const source = ctx.source;
			if (mode === 'clone' && (!source || !/\.(?:wav|mp3)$/iu.test(source.filename) || source.bytes.length > 7_500_000)) {
				throw new Error('Xiaomi MiMo voice cloning requires a WAV or MP3 sample up to 7.5 MB.');
			}
			if (mode === 'design' && (typeof style !== 'string' || !style.trim())) throw new Error('Provide a Xiaomi MiMo voice design description.');
			const messages = [
				...(typeof style === 'string' && style.trim() ? [{ role: 'user', content: style }] : []),
				{ role: 'assistant', content: ctx.prompt },
			];
			const audio = { format, ...(mode === 'basic' && { voice }),
				...(mode === 'clone' && source && { voice: mediaDataUrl(source) }) };
			const reply = await mediaJson<MimoReply>(ctx, ctx.endpoint, { model: ctx.model, messages, audio, stream: false });
			const data = reply.choices?.[0]?.message?.audio?.data;
			if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) throw new Error('Xiaomi MiMo returned no synthesized audio.');
			return { bytes: Buffer.from(data, 'base64'), extension: format };
		},
	});
	const recognize: MediaAdapter = {
		providerId, operation: 'speech-recognition', models: ['mimo-v2.5-asr'], input: 'audio', endpoint,
		fields: [{ key: 'language', label: ['Recognition language', '识别语种', '識別語種'], choices: ['auto', 'zh', 'en'], default: 'auto' }],
		async run(ctx) {
			const source = ctx.source;
			if (!source || !/\.(?:wav|mp3)$/iu.test(source.filename) || source.bytes.length > 7_500_000) {
				throw new Error('Xiaomi MiMo transcription requires WAV or MP3 up to 7.5 MB.');
			}
			const content = [{ type: 'input_audio', input_audio: { data: mediaDataUrl(source) } }];
			const reply = await mediaJson<MimoReply>(ctx, ctx.endpoint, {
				model: ctx.model, messages: [{ role: 'user', content }],
				asr_options: { language: ctx.options.language ?? 'auto' }, stream: false,
			});
			const text = reply.choices?.[0]?.message?.content;
			if (typeof text !== 'string' || !text.trim()) throw new Error('Xiaomi MiMo returned no transcript.');
			return { text };
		},
	};
	return [synthesize('basic'), synthesize('design'), synthesize('clone'), recognize];
});
