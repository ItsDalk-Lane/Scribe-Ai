import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor } from '@testing-library/react/pure';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import type {
	KnowledgeFileDetail,
	KnowledgeFileSummary,
	KnowledgeTranscriptionService,
	TranscribeModelChoice,
	TranscribeOptions,
	TranscribePreview,
	TranscribeResult,
} from '../../orchestration/knowledge';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';

const CHOICE: TranscribeModelChoice = { providerId: 'p1', model: 'vision' };
const PREVIEW: TranscribePreview = {
	path: 'docs/scan.pdf', pages: 3, completedPages: 1, model: CHOICE,
	address: 'https://api.example.com', estimatedInputTokens: 3000, estimatedOutputTokens: 3000,
	cost: 0.054, notePath: 'docs/scan（转写）.md',
};

function fakeService(overrides: {
	choices?: TranscribeModelChoice[];
	preview?: TranscribePreview;
	transcribe?: (path: string, options: TranscribeOptions) => Promise<TranscribeResult>;
} = {}) {
	const prescans: Array<{ path: string; choice?: TranscribeModelChoice }> = [];
	const starts: Array<{ path: string; options: TranscribeOptions }> = [];
	const service = {
		availableChoices: () => overrides.choices ?? [CHOICE, { providerId: 'p1', model: 'vision-b' }],
		prescan: async (path: string, choice?: TranscribeModelChoice) => {
			prescans.push({ path, choice });
			return overrides.preview ?? PREVIEW;
		},
		transcribe: async (path: string, options: TranscribeOptions) => {
			starts.push({ path, options });
			if (overrides.transcribe) return overrides.transcribe(path, options);
			options.onProgress?.({ page: 2, total: 3, attempt: 1, status: 'transcribing' });
			await options.confirm(overrides.preview ?? PREVIEW);
			return { notePath: 'docs/scan（转写）.md', pages: 3, sourceHash: 'hash' };
		},
	};
	return { service: service as unknown as KnowledgeTranscriptionService, prescans, starts };
}

void test('转写对话框：本机预扫描展示接收方与费用，确认后逐页转写并可打开笔记', async (t) => {
	mockModalHost(t);
	const { KnowledgeTranscribeContent } = await import('../KnowledgeTranscribe');
	const { service, starts } = fakeService();
	const openedNotes: string[] = [];
	const done: TranscribeResult[] = [];
	const view = renderInDom(t, <KnowledgeTranscribeContent service={service} path="docs/scan.pdf"
		openNote={async (path) => { openedNotes.push(path); }}
		onDone={(result) => done.push(result)} />);
	await waitFor(() => assert.match(view.container.textContent ?? '', /3 pages/u));
	const text = view.container.textContent ?? '';
	assert.match(text, /1 pages already transcribed/u);
	assert.match(text, /api\.example\.com/u);
	assert.match(text, /\$0\.054/u);
	assert.match(text, /docs\/scan（转写）\.md/u);
	assert.match(text, /Page images leave this device/u);
	const start = view.getByRole<HTMLButtonElement>('button', { name: 'Start transcription' });
	await waitFor(() => assert.equal(start.disabled, false));
	dispatchInDom(() => fireEvent.click(start));
	await waitFor(() => assert.match(view.container.textContent ?? '', /Transcribed 3 pages/u));
	assert.equal(starts.length, 1);
	assert.deepEqual(starts[0]!.options.choice, CHOICE);
	assert.equal(done.length, 1);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Open note' })));
	assert.deepEqual(openedNotes, ['docs/scan（转写）.md']);
});

void test('转写对话框：没有支持图片的模型时给出指引且不能开始', async (t) => {
	mockModalHost(t);
	const { KnowledgeTranscribeContent } = await import('../KnowledgeTranscribe');
	const { service, starts } = fakeService({ choices: [] });
	const view = renderInDom(t, <KnowledgeTranscribeContent service={service} path="docs/scan.pdf" />);
	await waitFor(() => assert.match(view.container.textContent ?? '', /No available model supports image input/u));
	assert.equal(view.getByRole<HTMLButtonElement>('button', { name: 'Start transcription' }).disabled, true);
	assert.equal(starts.length, 0);
});

void test('转写对话框：运行中可停止，停止后回到预览并刷新续跑进度', async (t) => {
	mockModalHost(t);
	const { KnowledgeTranscribeContent } = await import('../KnowledgeTranscribe');
	const { service, prescans } = fakeService({
		transcribe: (_path, options) => new Promise<TranscribeResult>((_resolve, reject) => {
			options.onProgress?.({ page: 1, total: 3, attempt: 1, status: 'transcribing' });
			options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
		}),
	});
	const view = renderInDom(t, <KnowledgeTranscribeContent service={service} path="docs/scan.pdf" />);
	const start = view.getByRole<HTMLButtonElement>('button', { name: 'Start transcription' });
	await waitFor(() => assert.equal(start.disabled, false));
	dispatchInDom(() => fireEvent.click(start));
	await waitFor(() => assert.match(view.container.textContent ?? '', /Transcribing page 1 of 3/u));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Stop' })));
	await waitFor(() => assert.ok(view.getByRole('button', { name: 'Start transcription' })));
	assert.ok(prescans.length >= 2, '停止后应重新预扫描以显示续跑进度');
});

function pdfFixture(scanned: boolean): { file: KnowledgeFileSummary; detail: KnowledgeFileDetail } {
	const file: KnowledgeFileSummary = {
		path: 'docs/scan.pdf', kind: 'pdf', title: 'scan', contentFingerprint: 'f', versionFingerprint: 'v',
		sourceSize: 100, mtimeMs: 1, charCount: 0, blockCount: 0, chunkCount: 0, status: 'failed',
		createdAt: 1, updatedAt: 1, indexedAt: 0, knowledgePoints: 0, entities: 0, relations: 0,
		vectors: 0, missingVectors: 0, failedAttempts: 1,
	};
	const detail: KnowledgeFileDetail = {
		document: {
			path: file.path, kind: 'pdf', title: 'scan', contentFingerprint: 'f', versionFingerprint: 'v',
			sourceSize: 100, mtimeMs: 1, charCount: 0, blockCount: 0, chunkCount: 0, status: 'failed',
			createdAt: 1, updatedAt: 1, indexedAt: 0,
		},
		chunks: [], knowledgePoints: [], entities: [], relations: [], metadata: undefined, vectorStatus: [],
		failures: [{
			id: 1, jobId: null, path: file.path, stage: 'parse',
			code: scanned ? 'no-extractable-text' : 'model-failed',
			message: scanned ? '扫描版 PDF 没有文字层' : '模拟失败',
			details: scanned ? { scanned: true, pages: 3 } : {}, createdAt: 1,
		}],
	};
	return { file, detail };
}

function managerPlugin(detail: KnowledgeFileDetail, file: KnowledgeFileSummary): ScribeAiPlugin {
	const host = {
		start: async () => {},
		config: () => ({ excludeFiles: [] }),
		listFiles: () => [file],
		getFileDetail: () => detail,
	};
	return { app: {} as App, services: { knowledge: host } } as unknown as ScribeAiPlugin;
}

void test('管理界面：扫描版 PDF 失败时提供转写入口，普通失败不显示', async (t) => {
	mockModalHost(t);
	const { KnowledgeManagerContent } = await import('../KnowledgeManager');
	const scanned = pdfFixture(true);
	const opened: string[] = [];
	const view = renderInDom(t, <KnowledgeManagerContent plugin={managerPlugin(scanned.detail, scanned.file)}
		openTranscribe={(path) => opened.push(path)} />);
	await waitFor(() => assert.ok(view.getByRole('button', { name: 'Transcribe to note' })));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Transcribe to note' })));
	assert.deepEqual(opened, ['docs/scan.pdf']);

	const ordinary = pdfFixture(false);
	const other = renderInDom(t, <KnowledgeManagerContent plugin={managerPlugin(ordinary.detail, ordinary.file)} />);
	await waitFor(() => assert.match(other.container.textContent ?? '', /docs\/scan\.pdf/u));
	assert.equal(other.queryAllByRole('button', { name: 'Transcribe to note' }).length, 0);
});