import { objectSchema, type InferSchema } from '../defineTool';

const text = { type: 'string' } as const;
const media = objectSchema({
	integrity: objectSchema({ bytes: { type: 'integer', minimum: 1 }, sha256: text }, ['bytes', 'sha256']),
	kind: { enum: ['image', 'video', 'audio'] }, path: text, sampleRate: { type: 'integer', minimum: 1 },
}, ['kind', 'path']);

export const savedMedia = objectSchema({
	content: text, generatedMedia: { type: 'array', items: media, minItems: 1 },
}, ['content', 'generatedMedia']);

// 命中已有视频任务时不一定有新的任务编号。失败回执也要保留 isError。
export const videoJob = objectSchema({
	content: text, generatedVideoJobId: text, isError: { type: 'boolean' },
}, ['content', 'isError']);
export const mediaResult = { oneOf: [text, savedMedia, videoJob] } as const;

export function renderMedia(value: InferSchema<typeof mediaResult>) {
	return typeof value === 'string' ? value : Promise.resolve(value);
}
