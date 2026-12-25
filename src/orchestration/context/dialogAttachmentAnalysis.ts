import { videoMime } from '../../communication/modelVideo';
import { isImageFile } from '../../tools/support/imageData';
import type { ModelService, NoteRef, RunContext, RunObserver, SavedMediaAnalysisItem, ScribeSettings } from '../../types';
import type { UsagePreview, UsageRecord } from '../meteredService';
import { isPdfAnalysisModelAvailable } from '../settings/modelAvailability';
import type { DialogAttachmentAccess } from './dialogAttachments';
import { createFileAnalysis } from './fileAnalysis';
import { fileParseKind } from './fileAttachments';
import { createPdfAnalysis } from './pdfAnalysis';
import { createVideoAnalysis } from './videoAnalysis';
import { transcodableVideo } from './videoEncoding';

type Models = Pick<ModelService, 'send' | 'contextLimits' | 'modelCapabilities' | 'modelOrigin' | 'modelType'
	| 'prepareModel' | 'uploadFile' | 'tracksDispatch' | 'withPreparedModels'> & Partial<Pick<ModelService, 'modelConnection'>>;

const reportPreviewBytes = 12_000;

/** Read old binary files only when requested by the model, using the current user's question. */
export function createDialogAttachmentAnalysis(ctx: RunContext, settings: ScribeSettings, models: Models | undefined,
	documentItems: (kind: 'file-item' | 'pdf-item') => { previous: SavedMediaAnalysisItem[]; alreadySaved: boolean; save(item: SavedMediaAnalysisItem): Promise<void> },
	record: UsageRecord, preview: UsagePreview | undefined, confirmResume?: RunObserver['confirmResume']): NonNullable<DialogAttachmentAccess['analyze']> {
	const pending = new Map<NoteRef, Promise<string | undefined>>();
	const items = { alreadySaved: false, save: async () => {} };

	async function read(scope: RunContext, ref: NoteRef): Promise<string | undefined> {
		const { path } = ref;
		if (ref.editorText || ref.lines) return;
		const kind = fileParseKind(path);
		const mimeType = transcodableVideo(path);
		const imageFallback = kind === 'image' && isImageFile(path)
			&& models?.modelCapabilities?.(ctx.model.providerId, ctx.model.model).imageInput === false;
		if (mimeType) {
			if (!models) throw new Error('当前没有可用的视频解析连接。');
			const video = await createVideoAnalysis(scope, settings, models, record, async () => {}, items,
				confirmResume, preview, { path, mimeType, nativeMime: videoMime(path) });
			const reports = await video?.read(reportPreviewBytes);
			if (!reports?.length) throw new Error('请在「服务 → 视频解析」选择可读取本地视频的模型，或切换到支持原生视频的聊天模型。');
			return reports[0]!.content;
		}
		if (kind === 'pdf' && settings.pdfModel && models && isPdfAnalysisModelAvailable(settings, settings.pdfModel, models)) {
			const pdf = await createPdfAnalysis(scope, settings, models, record, documentItems('pdf-item'), { preview, confirmResume });
			return (await pdf?.(reportPreviewBytes))?.[0]?.content;
		}
		if (kind === 'pdf' || kind === 'document' || kind === 'image' && (!isImageFile(path) || imageFallback)) {
			const file = await createFileAnalysis(scope, settings, models, record, [path], documentItems('file-item'),
				{ preview, confirmResume, saveReport: async () => {} });
			return (await file?.(reportPreviewBytes))?.[0]?.content;
		}
		return undefined;
	}

	return (scope, ref) => {
		const existing = pending.get(ref);
		if (existing) return existing;
		const request = read({ ...ctx, ...scope }, ref).catch((error: unknown) => {
			pending.delete(ref);
			throw error;
		});
		pending.set(ref, request);
		return request;
	};
}
