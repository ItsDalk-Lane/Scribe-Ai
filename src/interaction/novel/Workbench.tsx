import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { NovelAssistant } from '../../orchestration/novel/assistant';
import { novelTools, type NovelRequest } from '../../orchestration/novel/ai';
import { previewAdoption } from '../../orchestration/novel/adopt';
import type { HistoryFilter, NovelCard } from '../../orchestration/novel/cards';
import { noteStep, novelSteps, stepFields, stepKind, type NovelStep } from '../../orchestration/novel/model';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Assistant } from './Assistant';
import { NovelEditor, type EditorTarget, type NovelEditorProps } from './editor';
import { NovelHistory, NovelReview, type ReviewProps } from './review';
import { NovelManage, type Panel } from './manage';
import { a } from './assistantCopy';
import { t } from './copy';
import { refFor, requestFor } from './requests';
import { stepName, stateName, toolName } from './text';

type Props = {
	ai: NovelAssistant;
	onOpen: (path: string) => Promise<void>;
	onShelf: () => Promise<void>;
	onSettings?: () => void;
};

const phaseIcons = {todo: 'circle', editing: 'pencil-line', review: 'refresh-cw', done: 'circle-check', skip: 'skip-forward'};
const utilityPanels = [
	['files', 'folder-open'], ['author', 'sliders-horizontal'], ['records', 'book-marked'], ['journal', 'history'], ['export', 'download'],
] as const;

export function Workbench({ai, onOpen, onShelf, onSettings}: Props) {
	const {desk} = ai;
	useSyncExternalStore(desk.subscribe, desk.getVersion);
	const {book, state: {step, cards}, active, journal: {data: {accepted: receipts}}} = desk;
	const root = useRef<HTMLDivElement>(null);
	const focus = useRef<EditorTarget | undefined>(undefined);
	const [size, setSize] = useState<'small' | 'medium' | 'large'>('large');
	const [left, setLeft] = useState(true);
	const [right, setRight] = useState(true);
	const [zen, setZen] = useState(false);
	const [panel, setPanel] = useState<Panel>();
	const [chapterId, setChapterId] = useState<string>();
	const [recordId, setRecordId] = useState<string>();
	const [filter, setFilter] = useState<HistoryFilter>({});
	const [selected, setSelected] = useState<string>();
	const [chat, setChat] = useState(false);
	const [request, setRequest] = useState<{input: NovelRequest; key: number}>();
	const next = useRef(0);
	const card = cards.find(c => c.id === selected);
	const base = desk.base;
	const preview = useMemo(() => card?.alts.length
		? previewAdoption({...base, diskStatus: base.book.status, book}, card, receipts) : undefined, [base, book, card, receipts]);
	const running = cards.find(c => c.status === 'running');
	const issue = desk.needsRecovery ? 'recovery' : desk.recovered || desk.save === 'error' && desk.dirty ? 'conflict' : undefined;
	const count = novelSteps.filter(s => book.status[s] === 'done' || book.status[s] === 'skip').length;
	useLayoutEffect(() => { focus.current = undefined; }, [step, active?.id]);
	useLayoutEffect(() => {
		const frame = root.current;
		if (!frame) return;
		const resize = () => {
			const w = frame.clientWidth;
			if (!w) return;
			const narrow = w < 730;
			setSize(narrow ? 'small' : w < 1080 ? 'medium' : 'large');
			setRight(w >= 1080);
			setLeft(!narrow);
		};
		resize();
		const observer = new ResizeObserver(resize);
		observer.observe(frame);
		return () => observer.disconnect();
	}, []);
	const run = (action: () => Promise<unknown>) => { void action().catch(desk.report); };
	function closeDrawer() {
		if (size !== 'large') setRight(false);
		if (size === 'small') setLeft(false);
	}
	const go = (s: NovelStep, id?: string) => {
		focus.current = undefined;
		desk.navigate(s, id);
		closeDrawer();
	};
	const openNote = (id: string) => run(async () => {
		if (!desk.busy) await desk.sync();
		const note = desk.base.book.notes.find(n => n.id === id);
		if (!note) throw new Error(a('invalid'));
		await onOpen(note.path);
	});
	const openPanel = (type: Panel, id?: string, record?: string) => {
		closeDrawer();
		setSelected(undefined);
		setChat(false);
		setChapterId(id ?? (step === 10 ? active?.id : undefined));
		setRecordId(record);
		setPanel(type);
	};
	const showChat = (input: NovelRequest) => {
		closeDrawer();
		setPanel(undefined);
		setSelected(undefined);
		setRequest({input, key: ++next.current});
		setChat(true);
	};
	const select = (id?: string) => {
		if (id) {
			setChat(false);
			closeDrawer();
		}
		setSelected(id);
	};
	const start = (target: EditorTarget, action: string) => run(async () => {
		const {book: latest} = await desk.sync();
		if (target.noteId && !latest.notes.some(n => n.id === target.noteId)) throw new Error(a('invalid'));
		showChat(requestFor(latest, target, action));
	});
	const quote = (target: EditorTarget) => run(async () => {
		const {book: latest} = await desk.sync();
		if (target.selection?.text) {
			// The selection is the discussion subject, even when made in a different chapter of the manuscript.
			if (!target.noteId || !refFor(latest, target)) throw new Error(a('invalid'));
			showChat(requestFor(latest, target, 'discuss'));
			return;
		}
		const keys = target.key ? [target.key] : stepFields[target.step];
		const added = keys.map(key => refFor(latest, {...target, key})).filter(ref => !!ref);
		if (!added.length) throw new Error(a('hint'));
		const refs = desk.session.refs.filter(r => !added.some(ref => r.noteId === ref.noteId && r.field === ref.field && r.text === ref.text));
		desk.updateSession({refs: [...refs, ...added]});
		showChat(requestFor(latest, {step, noteId: active?.id}, 'discuss'));
	});
	const toolAction = (tool: string) => {
		const cursor = focus.current;
		const current = cursor?.step === step && cursor?.noteId && book.notes.some(n => n.id === cursor.noteId);
		const local = current && (cursor?.selection?.text || step === 10 && cursor.key === 'body');
		start(local ? cursor : {step, noteId: active?.id}, tool);
	};
	const showHistory = (id?: string, field?: string) => {
		setFilter(id ? {noteId: id, field} : {});
		setZen(false);
		setRight(true);
		if (size === 'small') setLeft(false);
	};
	const retry = (result: NovelCard) => {
		const {refs, attachments, hint, ...original} = result.request;
		if (original.noteId && !book.notes.some(n => n.id === original.noteId)) { desk.report(new Error(a('invalid'))); return; }
		desk.changeSession();
		desk.updateSession({draft: hint ?? '', refs: refs ?? [], attachments: attachments ?? []});
		showChat({...original, retrieved: undefined, exclude: [], history: undefined});
	};
	const review: ReviewProps = {
		book, step, noteId: active?.id, cards, card, receipts, filter, preview, busy: desk.busy,
		onFilter: setFilter, onSelect: select, onStop: () => ai.stop(), onOpen: openNote,
		onUpdate: (id, edits) => desk.patchCard(id, edits),
		onAccept: (result, digest) => run(async () => {
			const id = await desk.accept(result.id, digest).catch(error => {
				if (desk.journal.data.pending) openPanel('recovery');
				else select();
				throw error;
			});
			const note = desk.book.notes.find(n => n.id === id);
			select();
			if (note?.kind === 'memory') openPanel('records', note.links.chapters?.[0], note.id);
			else if (note) go(stepKind[result.request.step] === note.kind ? result.request.step : noteStep(note) ?? step, id);
		}),
		onDiscuss: (_result, text) => {
			desk.updateSession({attachments: [...desk.session.attachments, {label: a('prior'), text, bookId: book.id}]});
			showChat(requestFor(book, {step, noteId: active?.id}, 'discuss'));
		},
		onRevise: (result, text) => {
			desk.changeSession();
			desk.updateSession({draft: a('reviewHint'), attachments: [{label: a('answer'), text, bookId: book.id}]});
			const {noteId, field, selection, step: source} = result.request;
			showChat(requestFor(book, {step: source, noteId, key: field, selection}, 'rewrite'));
		},
		onRetry: retry, onDelete: id => { desk.deleteCard(id); select(); },
		onUndo: commit => run(async () => { await desk.undo(commit); select(); }),
	};
	const editor: NovelEditorProps = {
		book, step, noteId: active?.id, busy: desk.busy, save: desk.save, onOpen: openNote,
		onGo: (s, id) => run(async () => { await desk.sync(); go(s, id); }),
		onEdit: (id, field, value, composing) => {
			try { desk.edit(id, field, value, composing); }
			catch (error) { desk.report(error); }
		},
		onSave: () => run(() => desk.flush()),
		onCreate: (s, name, kind) => run(async () => {
			const item = await desk.apply(t('create'), edit => edit.add(stepKind[s], kind ? {name, kind} : {name}));
			go(s, item.id);
		}),
		onMove: (id, delta) => run(() => desk.apply(t('move'), edit => edit.sort(id, delta))),
		onLink: (id, key, ids) => run(() => desk.apply(t('bookFiles'), edit => edit.link(id, key, ids))),
		onSplit: (id, offset, name, scenes) => run(async () => {
			const note = await desk.apply(t('move') + ' · ' + name, edit => edit.split(id, offset, name, scenes));
			go(10, note.id);
		}),
		onMerge: (id, other) => run(async () => {
			await desk.apply(stepName(10), edit => edit.merge(id, other));
			go(10, id);
		}),
		onStatus: (s, status, advance) => run(async () => {
			await desk.apply(stepName(s) + ' · ' + stateName(status, s), edit => edit.status(s, status));
			if (advance && s < 10) go((s + 1) as NovelStep);
		}),
		onAI: start, onQuote: quote, onHistory: showHistory,
		onFocus: target => { focus.current = target; },
		onMemory: id => openPanel('records', id),
	};

	const nav = !zen && left;
	const history = !zen && right;
	const docked = history && size === 'large';
	const launch = () => {
		closeDrawer();
		if (request) setChat(true);
		else showChat(requestFor(book, {step, noteId: active?.id}, 'discuss'));
	};
	return <div className="scribe-novel-shell scribe-novel-workbench" ref={root} data-size={size} data-nav={nav} data-history={history}
		onKeyDown={event => {
			if (event.defaultPrevented || event.nativeEvent.isComposing || selected || panel) return;
			if (event.key === 'Escape') {
				if (chat) setChat(false);
				else if (zen) setZen(false);
				else closeDrawer();
			}
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
				event.preventDefault();
				run(() => desk.flush());
			}
		}}>
		<header className="scribe-novel-top">
			<div className="scribe-novel-flex">
				<IconButton icon="panel-left" variant="ghost" aria-label={t('outline')} aria-pressed={nav} onClick={() => {
					setZen(false);
					setLeft(!nav);
					if (size === 'small') setRight(false);
				}}/>
				<Button size="sm" variant="ghost" className="scribe-novel-breadcrumb" title={book.title} disabled={!!running} onClick={() => run(onShelf)}>
					<Icon name="library"/><span>{book.title}</span>
				</Button>
				<Icon name="chevron-right"/><strong>{stepName(step)}</strong>
			</div>
			<div className="scribe-novel-flex">
				<small className="scribe-novel-save-message">{book.readOnly ? t('readOnly') : desk.busy ? t('wait') :
					desk.save === 'saved' ? t('saved') : ''}</small>
				{!docked && <IconButton className="scribe-novel-launch" icon="sparkles" variant="ghost"
					aria-label={running ? a('generating') : a('assistant')} onClick={launch}/>}
				<IconButton icon={zen ? 'minimize' : 'maximize'} variant="ghost" aria-label={t(zen ? 'leaveFocus' : 'focus')}
					onClick={() => setZen(!zen)}/>
				<IconButton variant="ghost" icon="folder-open" aria-label={t('files')} onClick={() => openPanel('files')}/>
				<IconButton variant="ghost" icon="panel-right" aria-label={t('history')} aria-pressed={history} onClick={() => {
					if (history) setRight(false);
					else showHistory();
				}}/>
			</div>
		</header>
		{nav && <nav aria-label={t('outline')} className="scribe-novel-nav">
			<div className="scribe-novel-between">
				<Button variant="ghost" disabled={!!running} onClick={() => run(onShelf)}>
					<Icon name="library"/>{t('library')}<Icon name="chevron-down"/></Button>
				<IconButton variant="ghost" icon="folder-cog" aria-label={t('more')} onClick={() => openPanel('files')}/>
			</div>
			<div className="scribe-novel-bookplate">
				<div className="scribe-novel-book-title">{book.title}</div>
				<small>{t('steps')} · {count} / 10</small>
				<div className="scribe-novel-ticks">{novelSteps.map(index => <span key={index} data-state={book.status[index]}/>)}</div>
			</div>
			<div className="scribe-novel-menu">
				{novelSteps.map(s => <Button key={s} variant="ghost" title={stateName(book.status[s] ?? 'todo', s)} aria-current={s === step ? 'step' : undefined}
					onClick={() => editor.onGo(s)}>
					<small>{String(s).padStart(2, '0')}</small><span>{stepName(s)}</span>
					<Icon name={phaseIcons[book.status[s] ?? 'todo']} size="sm"/>
				</Button>)}
				<Button variant="ghost" aria-current={step === 11 ? 'page' : undefined} onClick={() => editor.onGo(11)}>
					<Icon name="globe-2"/><span>{stepName(11)}</span></Button>
			</div>
			<div className="scribe-novel-menu scribe-novel-toolbox">
				<small>{t('tools')}</small>
				{[...new Set([...novelTools[step], 'review'])].map(tool => <Button key={tool} variant="ghost" size="sm"
					onClick={() => toolAction(tool)}><Icon name={tool === 'review' ? 'scan-text' : 'wand-sparkles'}/>
					{tool === 'review' && step !== 10 ? a('reviewStep') : toolName(tool)}</Button>)}
				{step === 10 && <Button variant="ghost" size="sm" onClick={() => run(async () => {
					await desk.sync();
					showChat({step: 10, noteId: active?.id, mode: 'review', all: true, field: 'body'});
				})}><Icon name="book-open-check"/>{a('bookReview')}</Button>}
			</div>
			<footer>{utilityPanels.slice(1).map(([type, icon]) =>
				<IconButton key={type} icon={icon} variant="ghost" aria-label={t(type)} onClick={() => openPanel(type)}/>)}</footer>
		</nav>}
		<main className="scribe-novel-main">
			{(book.readOnly || issue || desk.error) && <div role="alert" className="scribe-novel-alert">
				<span>{book.readOnly || desk.error || (issue ? t(issue) : '')}</span>
				{issue && <Button size="sm" onClick={() => openPanel(issue)}>{t(issue)}</Button>}
				{desk.error && <IconButton variant="ghost" size="sm" icon="x" aria-label={t('close')} onClick={() => desk.report(undefined)}/>}
			</div>}
			<NovelEditor {...editor}/>
		</main>
		{history && <NovelHistory {...review}/>}
		{docked && !chat && !selected && !panel && <Button className="scribe-novel-launch" variant="primary" onClick={launch}>
			<Icon name="sparkles"/>{running ? a('generating') : a('assistant')}</Button>}
		{request && <Assistant key={request.key} ai={ai} initial={request.input} hidden={!chat || !!panel || !!selected}
			onClose={() => setChat(false)} onSettings={onSettings} onSelect={select}/>}
		{card && <NovelReview key={card.id} {...review}/>}
		{panel && <NovelManage desk={desk} panel={panel} chapterId={chapterId} recordId={recordId} onClose={() => setPanel(undefined)}
			onOpen={openNote} onPanel={type => openPanel(type, chapterId)}
			onAI={(id, newFact) => run(async () => {
				const {book: latest} = await desk.sync();
				if (!latest.notes.some(n => n.id === id && n.kind === 'chapter')) throw new Error(a('invalid'));
				showChat({step: 10, noteId: id, field: 'body', mode: 'memory', newFact});
			})}/>}
	</div>;
}
