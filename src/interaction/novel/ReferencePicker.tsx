import {useMemo, useState} from 'react';
import type {NovelRef, NovelRequest} from '../../orchestration/novel/ai';
import type {NovelBook} from '../../orchestration/novel/model';
import {messageOf} from '../../orchestration/novel/desk';
import {Button} from '../../ui/Button';
import {IconButton} from '../../ui/IconButton';
import {Textarea} from '../../ui/Textarea';
import {readSelection} from './editor/state';
import {bookReferences} from './requests';
import {a} from './assistantCopy';
import {t} from './copy';

interface Props {
	book: NovelBook;
	query: string;
	request: NovelRequest;
	onAdd: (ref: NovelRef) => void;
}

export function ReferencePicker({book, query, request, onAdd}: Props) {
	const result = useMemo(() => {
		try { return {items: bookReferences(book, query, request)}; }
		catch (error) { return {error: messageOf(error)}; }
	}, [book, query, request]);
	const [editing, setEditing] = useState<NovelRef>();
	const [selection, setSelection] = useState('');
	if (!result.items) return <small role="alert">{result.error}</small>;
	if (!result.items.length) return <small>{a('noSources')}</small>;
	const item = result.items.find(({ref}) => ref.noteId === editing?.noteId && ref.field === editing.field && ref.version === editing.version);
	if (item) {
		const {ref, partialOnly} = item;
		const text = ref.text ?? '';
		return <>
			<Button size="sm" variant="ghost" onClick={() => setEditing(undefined)}>{t('back')}</Button>
			<strong>{ref.label}</strong>
			{partialOnly && <small>{a('excerptOnly')}</small>}
			<Textarea readOnly rows={8} aria-label={a('excerpt')} value={text} onSelect={event => {
				const el = event.currentTarget;
				setSelection(readSelection(text, el.selectionStart, el.selectionEnd).text);
			}}/>
			<Button size="sm" variant="primary" disabled={!selection.trim() || partialOnly && selection.trim() === text.trim()}
				onClick={() => onAdd({...ref, text: selection})}>{a('attachExcerpt')}</Button>
		</>;
	}
	return <>
		<small>{a('referenceScope')}</small>
		{result.items.map(({ref, partialOnly}) => {
			const choose = () => { setSelection(''); setEditing(ref); };
			return <div className="scribe-novel-flex" key={JSON.stringify([ref.noteId, ref.field])}>
				<Button className="scribe-novel-cite" onClick={partialOnly ? choose : () => onAdd(ref)}>
					<strong>{ref.label}{partialOnly && ' · ' + a('excerpt')}</strong><small>{ref.text?.slice(0, 128)}</small>
				</Button>
				{!partialOnly && ref.field !== 'evidence' && <IconButton size="sm" icon="text-select" variant="ghost"
					aria-label={a('excerpt') + ' · ' + ref.label} onClick={choose}/>}
			</div>;
		})}
	</>;
}
