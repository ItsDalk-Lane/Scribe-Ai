import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Notice } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type {
	KnowledgeTranscriptionService,
	TranscribeModelChoice,
	TranscribePreview,
	TranscribeProgress,
	TranscribeResult,
} from '../orchestration/knowledge';
import { Button } from '../ui/Button';
import { DialogActions, DialogBody, DialogLayout } from '../ui/DialogLayout';
import { Icon } from '../ui/Icon';
import { Select, SelectOption } from '../ui/Select';
import { Spinner } from '../ui/Spinner';
import { createModalContentRoot } from '../ui/host/createModalContentRoot';
import { formatUsd } from './knowledgeFormat';
import { openKnowledgeOriginal } from './knowledgeNavigation';
import { tr } from './locales/translate';

function choiceKey(choice: TranscribeModelChoice): string {
	return choice.providerId + '/' + choice.model;
}

function progressText(progress: TranscribeProgress | undefined): string {
	if (!progress || progress.status === 'rendering') return tr('knowledge-transcribe-rendering');
	if (progress.status === 'writing') return tr('knowledge-transcribe-writing');
	return tr('knowledge-transcribe-running', {
		page: progress.page, total: progress.total, attempt: Math.max(1, progress.attempt),
	});
}

export interface KnowledgeTranscribeContentProps {
	service: KnowledgeTranscriptionService;
	path: string;
	close?: () => void;
	openNote?: (path: string) => Promise<void>;
	onDone?: (result: TranscribeResult) => void;
}

/** 扫描件转写对话框：本机预扫描展示接收方与费用，用户明确确认后才逐页外发。 */
export function KnowledgeTranscribeContent({ service, path, close, openNote, onDone }: KnowledgeTranscribeContentProps) {
	const choices = useMemo(() => service.availableChoices(), [service]);
	const [selected, setSelected] = useState(() => choices[0] ? choiceKey(choices[0]) : '');
	const [preview, setPreview] = useState<TranscribePreview>();
	const [error, setError] = useState('');
	const [phase, setPhase] = useState<'preview' | 'running' | 'done'>('preview');
	const [progress, setProgress] = useState<TranscribeProgress>();
	const [result, setResult] = useState<TranscribeResult>();
	const controller = useRef<AbortController | undefined>(undefined);

	const choice = choices.find((item) => choiceKey(item) === selected);

	useEffect(() => {
		let live = true;
		setPreview(undefined);
		setError('');
		if (!choice) {
			setError(tr('knowledge-transcribe-no-model'));
			return;
		}
		void service.prescan(path, choice).then((value) => {
			if (live) setPreview(value);
		}, (cause: unknown) => {
			if (live) setError(cause instanceof Error && cause.message ? cause.message : tr('knowledge-operation-failed'));
		});
		return () => { live = false; };
	}, [service, path, selected]);

	useEffect(() => () => controller.current?.abort(), []);

	const start = async () => {
		if (!choice || phase === 'running') return;
		setPhase('running');
		setError('');
		setProgress(undefined);
		const abort = new AbortController();
		controller.current = abort;
		try {
			// 预览页本身就是外发确认：用户看到接收方与费用后点击「开始转写」。
			const value = await service.transcribe(path, {
				choice,
				signal: abort.signal,
				onProgress: setProgress,
				confirm: async () => true,
			});
			setResult(value);
			setPhase('done');
			onDone?.(value);
		} catch (cause) {
			if (abort.signal.aborted) {
				setPhase('preview');
				void service.prescan(path, choice).then(setPreview, () => {});
				return;
			}
			setError(cause instanceof Error && cause.message ? cause.message : tr('knowledge-operation-failed'));
			setPhase('preview');
			void service.prescan(path, choice).then(setPreview, () => {});
		}
	};

	return <DialogLayout className="scribe-ui scribe-source-dialog scribe-knowledge-transcribe-dialog">
		<DialogBody className="scribe-knowledge-review-body">
			<div className="scribe-knowledge-review-banner" data-tone="remote" role="note">
				<Icon name="alert-triangle" />
				<div className="scribe-knowledge-review-banner-body">
					<div className="scribe-knowledge-review-banner-title"><bdi>{path}</bdi></div>
					<div className="scribe-source-help">{tr('knowledge-transcribe-intro')}</div>
					<div className="scribe-source-help">{tr('knowledge-transcribe-warning')}</div>
				</div>
			</div>

			{phase !== 'done' && <div className="scribe-knowledge-review-card">
				<div className="scribe-knowledge-review-card-head">
					<span>{tr('knowledge-transcribe-model')}</span>
				</div>
				<Select aria-label={tr('knowledge-transcribe-model')} value={selected}
					disabled={phase === 'running' || choices.length === 0}
					onValueChange={(value) => { if (typeof value === 'string') setSelected(value); }}>
					{choices.map((item) => <SelectOption key={choiceKey(item)} value={choiceKey(item)}>
						{item.providerId + ' / ' + item.model}
					</SelectOption>)}
				</Select>
			</div>}

			{phase === 'preview' && preview && <div className="scribe-knowledge-review-card">
				<table className="scribe-knowledge-table scribe-knowledge-review-table">
					<tbody>
						<tr>
							<td className="scribe-knowledge-col-role">{tr('knowledge-transcribe-pages-label')}</td>
							<td>{tr('knowledge-transcribe-pages', { pages: preview.pages })}
								{preview.completedPages > 0 && <span className="scribe-source-help"> · {tr('knowledge-transcribe-resume', { done: preview.completedPages })}</span>}
							</td>
						</tr>
						<tr>
							<td className="scribe-knowledge-col-role">{tr('knowledge-transcribe-address')}</td>
							<td><bdi>{preview.address}</bdi></td>
						</tr>
						<tr>
							<td className="scribe-knowledge-col-role">{tr('knowledge-transcribe-cost')}</td>
							<td>{preview.cost === null ? tr('knowledge-review-cost-unknown') : formatUsd(preview.cost)}
								<span className="scribe-source-help"> · {tr('knowledge-transcribe-estimate', {
									input: preview.estimatedInputTokens.toLocaleString(),
									output: preview.estimatedOutputTokens.toLocaleString(),
								})}</span>
							</td>
						</tr>
						<tr>
							<td className="scribe-knowledge-col-role">{tr('knowledge-transcribe-output')}</td>
							<td><bdi>{preview.notePath}</bdi></td>
						</tr>
					</tbody>
				</table>
			</div>}

			{phase === 'preview' && !preview && !error && <p className="scribe-knowledge-state-note" role="status"><Spinner /> {tr('knowledge-transcribe-prescanning')}</p>}
			{phase === 'running' && <p className="scribe-knowledge-state-note" role="status"><Spinner /> {progressText(progress)}</p>}
			{phase === 'done' && result && <div className="scribe-knowledge-review-card">
				<p role="status">{tr('knowledge-transcribe-done', { pages: result.pages })}</p>
				<p className="scribe-source-help"><bdi>{result.notePath}</bdi></p>
			</div>}
			{error && <p className="scribe-knowledge-error-line" role="alert">{error}</p>}
		</DialogBody>
		<div className="scribe-knowledge-dialog-foot">
			<span className="scribe-source-help scribe-knowledge-foot-status">{tr('knowledge-transcribe-foot')}</span>
			<DialogActions>
				{phase === 'running'
					? <Button onClick={() => controller.current?.abort()}>{tr('knowledge-transcribe-stop')}</Button>
					: phase === 'done'
						? <>
							{openNote && result && <Button onClick={() => void openNote(result.notePath)}>{tr('knowledge-transcribe-open-note')}</Button>}
							{close && <Button variant="primary" onClick={close}>{tr('knowledge-manager-close')}</Button>}
						</>
						: <>
							{close && <Button onClick={close}>{tr('cancel')}</Button>}
							<Button variant="primary" disabled={!preview || !choice} onClick={() => void start()}>
								{tr('knowledge-transcribe-start')}
							</Button>
						</>}
			</DialogActions>
		</div>
	</DialogLayout>;
}

/** 打开转写对话框；返回完成结果（取消或失败时为 undefined）。 */
export function openKnowledgeTranscribe(plugin: ScribeAiPlugin, path: string): Promise<TranscribeResult | undefined> {
	const service = plugin.services.knowledge?.transcription();
	if (!service) {
		new Notice(tr('knowledge-transcribe-unavailable'));
		return Promise.resolve(undefined);
	}
	const modal = new Modal(plugin.app).setTitle(tr('knowledge-transcribe-title'));
	modal.modalEl.addClass('scribe-knowledge-modal');
	modal.modalEl.addClass('scribe-knowledge-transcribe');
	const root = createModalContentRoot(modal, plugin.app.keymap);
	return new Promise((resolve) => {
		let result: TranscribeResult | undefined;
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		modal.onClose = () => { root.unmount(); finish(); };
		modal.onOpen = () => root.render(<KnowledgeTranscribeContent
			service={service} path={path}
			close={() => modal.close()}
			onDone={(value) => { result = value; }}
			openNote={async (notePath) => {
				await openKnowledgeOriginal(plugin.app, notePath);
				modal.close();
			}}
		/>);
		modal.open();
	});
}