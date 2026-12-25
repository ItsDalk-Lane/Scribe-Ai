import { useEffect, useState } from 'react';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { bookRoots, createBook } from '../../orchestration/novel/library';
import { novelMetadataPath, parseNovelBook } from '../../orchestration/novel/format';
import type { NovelDrive } from '../../orchestration/novel/storage';
import { messageOf } from '../../orchestration/novel/desk';
import { bookIndexScope } from '../../orchestration/novel/ai/search';
import type { ScribeServices } from '../../types';
import { t } from './copy';
import { selectUiText } from '../uiLanguage';

export function Shelf({drive, open, revision, problem, services, onSettings}: {
	drive: NovelDrive; open: (root: string) => Promise<void>; revision: number; problem?: string;
	services?: ScribeServices; onSettings?: () => void;
}) {
	const [title, setTitle] = useState('');
	const [root, setRoot] = useState<string>();
	const [working, setWorking] = useState(false);
	const [error, setError] = useState('');
	const [tick, setTick] = useState(0);
	const [books, setBooks] = useState<{path: string; name: string; completed: number; issue?: string}[]>([]);
	const [loaded, setLoaded] = useState(false);
	const path = root ?? (title.trim() ? selectUiText(['Novels/', '小说/', '小說/']) + title.trim().replace(/[/\\:#?<>*|"[\]^]/gu, '＿') : '');
	useEffect(() => {
		let active = true;
		const roots = bookRoots(drive);
		void Promise.all(roots.map(async dir => {
			const metadata = novelMetadataPath(dir);
			try {
				const book = parseNovelBook(dir, new Map([[metadata, await drive.read(metadata) ?? '']]));
				const completed = Object.values(book.status).filter(state => state === 'done' || state === 'skip').length;
				return {path: dir, name: book.title, completed, issue: book.readOnly};
			} catch (failure) {
				return {path: dir, name: dir, completed: 0, issue: messageOf(failure)};
			}
		})).then(list => {
			if (active) { setBooks(list); setLoaded(true); }
		});
		return () => { active = false; };
	}, [drive, tick, revision]);
	const scope = path.trim() && services ? bookIndexScope(path.trim(), services) : undefined;
	const enter = async (folder: string, create = false) => {
		if (working) return;
		setWorking(true);
		setError('');
		try {
			if (create && services && bookIndexScope(folder, services) !== scope) throw new Error(t('indexChanged'));
			if (create) await createBook(drive, folder, title.trim());
			await open(folder);
		} catch (failure) {
			setError(messageOf(failure));
			setWorking(false);
			setTick(n => n + 1);
		}
	};
	return <section className="scribe-novel-shell scribe-novel-library">
		<div className="scribe-novel-shelf">
			<div className="scribe-novel-brand"><Icon name="book-open-text"/> Scribe AI <span>/</span> {t('title')}</div>
			<h1>{t('libraryIntro')}</h1>
			<p>{t('libraryBody')}</p>
			<div className="scribe-novel-shelf-columns">
				<div className="scribe-novel-shelf-books">
					<div className="scribe-novel-between"><h3>{t('myBooks')}</h3>
						<IconButton variant="ghost" icon="refresh-cw" aria-label={t('refresh')} onClick={() => setTick(n => n + 1)}/>
					</div>
					{!books.length && <div className="scribe-novel-empty">
						<Icon name="library-big"/><strong>{loaded ? t('emptyShelf') : t('wait')}</strong>
						<small>{t('detect')}</small>
					</div>}
					{books.map(book => <Button key={book.path} className="scribe-novel-book" disabled={working}
						onClick={() => { void enter(book.path); }}>
						<Icon name="book-marked"/><span><strong>{book.name}</strong><small>{book.issue ?? book.path}</small></span>
						<small>{book.issue ? t('readOnly') : book.completed + ' / 10'}</small><Icon name="arrow-up-right"/>
					</Button>)}
				</div>
				<form className="scribe-novel-form scribe-novel-new" onSubmit={event => {
					event.preventDefault();
					if (title.trim() && path.trim()) void enter(path.trim(), true);
				}}>
					<div className="scribe-novel-flex"><Icon name="feather"/><h3>{t('newBook')}</h3></div>
					<label>{t('bookTitle')}<Input placeholder={t('bookHint')} value={title} onChange={e => setTitle(e.currentTarget.value)}/></label>
					<label>{t('folder')}<Input placeholder={t('folder')} value={path} onChange={e => setRoot(e.currentTarget.value)}/></label>
					<small>{t('newHelp')}</small>
					{scope && <div role="status" className={scope === 'indexExternal' ? 'scribe-novel-alert' : undefined}>
						<small>{t(scope)}</small>
						{onSettings && scope !== 'indexOff' && scope !== 'indexExcluded' &&
							<Button type="button" variant="ghost" size="sm" onClick={onSettings}>{t('indexSettings')}</Button>}
					</div>}
					<Button variant="primary" type="submit" disabled={!title.trim() || !path.trim() || working}>
						{working ? t('wait') : t('create')}<Icon name="arrow-right"/>
					</Button>
				</form>
			</div>
			{(error || problem) && <div role="alert" className="scribe-novel-alert">{error || problem}</div>}
		</div>
	</section>;
}
