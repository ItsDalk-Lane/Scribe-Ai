import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type TaskInput from '../components/TaskInput';

void test('the composer warns immediately about attached PDFs and enables sending after configuration', async (t) => {
	const hooks = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:obsidian-pdf-composer' } : next(id, context),
		load: (url, context, next) => url === 'test:obsidian-pdf-composer' ? {
			shortCircuit: true, format: 'commonjs', source: "exports.getLanguage = () => 'en'; exports.Platform = { isDesktopApp: true }; exports.Modal = class {};",
		} : next(url, context),
	});
	t.after(() => hooks.deregister());
	const { default: Composer } = await import('../components/TaskInput');
	type Props = ComponentProps<typeof TaskInput>;
	const ignore = () => {};
	const props: Props = {
		inputRef: { current: null }, busy: false, disabled: false, conversationId: 'fixture',
		context: {
			app: { vault: { adapter: {} } } as Props['context']['app'],
			conversationStore: {} as Props['context']['conversationStore'],
			refs: [{ kind: 'file', path: 'fixture.PDF' }], onAdd: ignore, onAddQuote: ignore, onRemove: ignore, onRemoveQuotes: ignore,
		},
		modelGroups: [{ id: 'chat', label: 'Chat provider', models: [{ id: 'chat-model', value: 'chat-model' }] }],
		modelValue: 'chat-model', thinking: { levels: [] }, error: '', instruction: '', skillMentions: [],
		skills: {} as Props['skills'], documentAnalysisSupported: true,
		onChange: ignore, onModelChange: async () => false, onThinkingChange: ignore, onSubmit: ignore, onStop: ignore,
	};
	const render = (override: Partial<Props> = {}) => renderToStaticMarkup(<Composer {...props} {...override} />);
	const submitButton = (markup: string) => {
		const button = markup.match(/<button\b[^>]*\btype="submit"[^>]*>/u)?.[0];
		assert.ok(button, 'The composer has a native submit button');
		return button;
	};
	const disabled = /\sdisabled=""(?:\s|>)/u;
	const unconfigured = render();
	assert.match(unconfigured, /role="alert">Select a PDF analysis model or link a file parsing key/u);
	assert.match(submitButton(unconfigured), disabled);

	const configured = render({ pdfAnalysisModelLabel: 'PDF provider / pdf-model' });
	assert.doesNotMatch(configured, /will be sent/u);
	assert.doesNotMatch(configured, /role="alert"/u);
	assert.doesNotMatch(submitButton(configured), disabled);

	const unsupported = render({ documentAnalysisSupported: false, pdfAnalysisModelLabel: 'PDF provider / pdf-model' });
	assert.match(unsupported, /role="alert">Send document attachments in a regular chat\./u);
	assert.match(submitButton(unsupported), disabled);

	const docxRef = { kind: 'file' as const, path: 'brief.docx' };
	const fileUnconfigured = render({ pdfAnalysisModelLabel: undefined, context: { ...props.context, refs: [docxRef] } });
	assert.match(fileUnconfigured, /role="alert">Link a DeepSeek API key for file parsing/u);
	assert.match(submitButton(fileUnconfigured), disabled);
	const fileConfigured = render({ fileAnalysisModelLabel: 'File provider / file-model', context: { ...props.context, refs: [docxRef] } });
	assert.doesNotMatch(fileConfigured, /role="alert"/u);
	assert.doesNotMatch(submitButton(fileConfigured), disabled);
	const pdfFallback = render({ pdfAnalysisModelLabel: undefined, fileAnalysisModelLabel: 'File provider / file-model' });
	assert.doesNotMatch(pdfFallback, /role="alert"/u);
	assert.doesNotMatch(submitButton(pdfFallback), disabled);

	const pngRef = { kind: 'file' as const, path: 'photo.png' };
	const imageFallback = render({ pdfAnalysisModelLabel: undefined, context: { ...props.context, refs: [pngRef] },
		imageAnalysisFallback: true });
	assert.match(imageFallback, /role="alert">Link a DeepSeek API key for file parsing/u);
	assert.match(submitButton(imageFallback), disabled);
	const imageFallbackReady = render({ pdfAnalysisModelLabel: undefined, fileAnalysisModelLabel: 'File provider / file-model',
		context: { ...props.context, refs: [pngRef] }, imageAnalysisFallback: true });
	assert.doesNotMatch(imageFallbackReady, /role="alert"/u);
	assert.doesNotMatch(submitButton(imageFallbackReady), disabled);
	const nativeImage = render({ pdfAnalysisModelLabel: undefined, context: { ...props.context, refs: [pngRef] } });
	assert.doesNotMatch(nativeImage, /role="alert"/u);
	assert.doesNotMatch(submitButton(nativeImage), disabled);

	const removed = render({ instruction: '普通对话', context: { ...props.context, refs: [] } });
	assert.doesNotMatch(removed, /role="alert"/u);
	assert.doesNotMatch(submitButton(removed), disabled);

	const goal = render({ composerMode: { kind: 'goal', onClose: ignore } });
	assert.doesNotMatch(goal, /metered request/u);
});
