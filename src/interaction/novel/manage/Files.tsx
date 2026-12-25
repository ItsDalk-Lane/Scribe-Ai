import { useState } from 'react';
import { exportManuscript } from '../../../orchestration/novel/library';
import { layout } from '../../../orchestration/novel/format/schema';
import { noteStep, notesOf, type NovelNote } from '../../../orchestration/novel/model';
import { Button } from '../../../ui/Button';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { Input } from '../../../ui/Input';
import { t } from '../copy';
import { stepName } from '../text';
import { moveOrRename, type FormProps } from './actions';
import { Impact } from './Impact';

export function Files({ desk, busy, run, onClose, onOpen, onDirty, onPanel }: FormProps) {
	const { book } = desk;
	const [target, setTarget] = useState<{ note: NovelNote; value: string }>();
	const meta = book.notes.find(note => note.kind === 'meta');
	const title = target?.note.kind === 'meta';
	const original = title ? meta?.fields.name : target?.note.path;
	const begin = (note: NovelNote) => {
		setTarget({ note, value: note.kind === 'meta' ? book.title : note.path });
	};
	const reset = () => { setTarget(undefined); onDirty(false); };
	const change = (value: string) => {
		if (!target) return;
		setTarget({ ...target, value });
		onDirty(value !== original);
	};
	const volumeBase = book.root + '/' + layout.chapter[1] + '/';
	const folder = target?.value.slice(volumeBase.length).split('/').slice(0, -1).join('/') ?? '';
	const notes = book.notes.slice().sort((a, b) => a.path.localeCompare(b.path));
	if (target) return <>
		<strong>{title ? t('bookTitle') : target.note.path}</strong>
		<small>{t(title ? 'titleHelp' : 'moveHelp')}</small>
		{target.note.kind === 'chapter' && <label>{t('volume')}
			<Input value={folder} disabled={busy} onChange={e => {
				const volume = e.target.value;
				const file = target.value.split('/').at(-1) ?? '';
				change(volumeBase + (volume ? volume + '/' : '') + file);
			}}/>
		</label>}
		<label>{t(title ? 'bookTitle' : 'path')}
			<Input autoFocus disabled={busy} value={target.value} onChange={e => change(e.target.value)}/>
		</label>
		<div className="scribe-novel-manage-row">
			<Button disabled={busy} onClick={reset}>{t('cancel')}</Button>
			<Button variant="primary" disabled={busy || !target.value.trim() || target.value === original}
				onClick={() => run(() => moveOrRename(desk, target.note, target.value), reset)}>
				{t(title ? 'rename' : 'move')}
			</Button>
		</div>
	</>;
	return <>
		<div className="scribe-novel-manage-row">
			<strong>{book.title}</strong>
			{meta && <Button size="sm" variant="ghost" disabled={Boolean(busy || meta.readOnly || book.readOnly)}
				onClick={() => begin(meta)}><Icon name="pencil"/>{t('rename')}</Button>}
			<Button size="sm" variant="ghost" onClick={() => onPanel('journal')}><Icon name="history"/>{t('journal')}</Button>
			<Button size="sm" variant="ghost" onClick={() => onPanel('export')}><Icon name="download"/>{t('export')}</Button>
		</div>
		<small>{book.root}</small>
		<Impact desk={desk} busy={busy} onOpen={onOpen} panel="files"/>
		{notes.map(note => {
			const step = note.kind !== 'memory' ? noteStep(note) : undefined;
			const movable = ['chapter', 'world', 'person', 'scene'].includes(note.kind);
			return <div key={note.path} className="scribe-novel-manage-row scribe-novel-file">
				<Icon name="file-text"/>
				<div className="scribe-novel-filename">
					<span>{note.path.slice(book.root.length + 1)}</span>
					{note.readOnly && <small>{note.readOnly}</small>}
				</div>
				{step && <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => {
					desk.navigate(step, note.id);
				}, onClose)}>{stepName(step)}</Button>}
				{movable && <Button size="sm" disabled={Boolean(busy || book.readOnly || note.readOnly)} onClick={() => begin(note)}>
					{t('move')}
				</Button>}
				<IconButton icon="arrow-up-right" size="sm" variant="ghost" disabled={busy}
					aria-label={t('openNote') + ' · ' + note.path} onClick={() => onOpen(note.id)}/>
			</div>;
		})}
	</>;
}

export function Export({ desk, run, busy }: FormProps) {
	const [format, setFormat] = useState<'md' | 'txt'>('md');
	const [path, setPath] = useState(() => desk.book.title.replace(/[<>:"/\\|?*#^[\]]/gu, '＿') + '.md');
	const [saved, setSaved] = useState('');
	const count = notesOf(desk.book, 'chapter').length;
	return <>
		<small>{t('exportHelp')}</small>
		<div className="scribe-novel-manage-row">
			{(['md', 'txt'] as const).map(type => <Button key={type} size="sm" aria-pressed={type === format}
				disabled={busy} variant={type === format ? 'primary' : 'default'} onClick={() => {
					setFormat(type);
					setPath(path.replace(/\.(?:txt|md)$/iu, '') + '.' + type);
					setSaved('');
				}}>{type === 'md' ? 'Markdown' : 'TXT'}</Button>)}
		</div>
		<label>{t('path')}
			<Input value={path} disabled={busy} onChange={event => { setPath(event.target.value); setSaved(''); }}/>
		</label>
		{!count && <small>{t('noChapters')}</small>}
		<Button variant="primary" disabled={busy || !count || !path.trim() || !!saved} onClick={() => run(async () => {
			const latest = await desk.sync();
			await exportManuscript(desk.drive, latest.book, format, path.trim());
			setSaved(path.trim());
		})}><Icon name="download"/>{t('manuscript')}</Button>
		{saved && <div role="status">{t('saved')} · {saved}</div>}
	</>;
}
