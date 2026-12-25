import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { searchNovel, type NovelRef, type NovelRequest, type NovelSearch } from '../../orchestration/novel/ai';
import type { NovelAssistant, Preview } from '../../orchestration/novel/assistant';
import type { NovelCard } from '../../orchestration/novel/cards';
import { messageOf } from '../../orchestration/novel/desk';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import { Textarea } from '../../ui/Textarea';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Checkbox } from '../../ui/Checkbox';
import { isImeComposing } from '../composerKeyboard';
import { a } from './assistantCopy';
import { t } from './copy';
import { fieldName, stepName, toolName } from './text';
import { Options } from './Options';
import { RequestPreview } from './RequestPreview';
import { nameOf, requestFor } from './requests';
import { ReferencePicker } from './ReferencePicker';

export interface AssistantProps {
	ai: NovelAssistant;
	initial: NovelRequest;
	hidden: boolean;
	onClose: () => void;
	onSelect: (id: string) => void;
	onSettings?: () => void;
}

type Pane = 'chat' | 'options' | 'search' | 'cite';
const modes = ['discuss', 'assist', 'full', 'review'] as const;

function ConversationLog({cards, onSelect, quote}: {cards: NovelCard[]; onSelect: (id: string) => void; quote: (text: string) => void}) {
	const tail = useRef<HTMLDivElement>(null);
	const latest = cards[0];
	useLayoutEffect(() => {
		const root = tail.current?.parentElement;
		if (root) root.scrollTop = root.scrollHeight;
	}, [latest?.text, latest?.status, latest?.id]);
	if (!cards.length) return <div className="scribe-novel-welcome">
		<Icon name="feather"/><strong>{a('openHint')}</strong><small>{a('intro')}</small>
	</div>;
	return <>
		{cards.slice(0, 40).reverse().map(card => {
			const {request: r} = card;
			const plain = r.mode === 'discuss' || r.mode === 'review';
			return <article key={card.id} className="scribe-novel-exchange">
				<div className="scribe-novel-user">
					<small>{stepName(r.step)} · {r.newFact ? a('fact') : r.mode === 'review' && r.all ? a('bookReview') : toolName(r.tool ?? r.mode)}</small>
					{r.hint || a('first')}
				</div>
				<div className="scribe-novel-reply">
					<div className="scribe-novel-flex"><Icon name="sparkles"/><strong>{a('assistant')}</strong>
						<small>{card.model}</small></div>
					<small>{a('material')} · {card.sources.length}</small>
					{plain && card.text && <p>{card.text}</p>}
					{card.status === 'running' && <small role="status">{a('generating')}</small>}
					{card.status !== 'running' && card.status !== 'complete' && <small>{card.error || a(card.status)}</small>}
					<div className="scribe-novel-flex">
						<Button size="sm" onClick={() => onSelect(card.id)}><Icon name="file-check-2"/>{a('card')}</Button>
						{plain && !(r.mode === 'review' && r.all) && card.text && card.status === 'complete' &&
							<Button variant="ghost" size="sm" onClick={() => quote(card.text)}><Icon name="quote"/>{a('quote')}</Button>}
					</div>
				</div>
			</article>;
		})}
		<div ref={tail}/>
	</>;
}

export function Assistant({ai, initial, hidden, onClose, onSelect, onSettings}: AssistantProps) {
	const {desk} = ai;
	const {book, session, state} = desk;
	const [params, setParams] = useState<NovelRequest>(initial);
	const [pane, setPane] = useState<Pane>(initial.mode === 'discuss' ? 'chat' : 'options');
	const [history, setHistory] = useState(true);
	const [query, setQuery] = useState('');
	const [refs, setRefs] = useState<NovelRef[]>([]);
	const [search, setSearch] = useState<NovelSearch>();
	const [preview, setPreview] = useState<Preview>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState('');
	const [large, setLarge] = useState(false);
	const [pos, setPos] = useState<{right: number; bottom: number}>();
	const drag = useRef<{x: number; y: number; right: number; bottom: number} | null>(null);
	const win = useRef<HTMLElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const ctrl = useRef<AbortController>(undefined);
	const cards = state.cards.filter(c => c.session === session.id);
	const running = state.cards.some(card => card.status === 'running');
	const {step, mode} = params;
	const note = book.notes.find(n => n.id === params.noteId);
	const target = nameOfTarget();
	const guidance = mode === 'discuss' ? a('discussion') : mode === 'review' ? a('readOnly') : a('noApply');
	const memory = mode === 'memory';
	const chosen = memory ? [] : session.refs;
	const extras = memory ? [] : session.attachments;
	const request: NovelRequest = {...params, hint: session.draft, refs: chosen, attachments: extras, retrieved: refs};
	function nameOfTarget() {
		if (params.newCount) return a('add') + ' × ' + params.newCount;
		if (params.all) return a(mode === 'review' ? 'bookReview' : 'all');
		if (params.ids) return a('custom') + ' · ' + params.ids.length;
		return [note?.fields.name && nameOf(note), params.field && fieldName(params.field)].filter(Boolean).join(' · ') || stepName(step);
	}
	function resetSearch() {
		ctrl.current?.abort();
		setSearch(undefined);
		setRefs([]);
	}
	function patch(p: Partial<NovelRequest>) {
		if ('pov' in p || 'noteId' in p || 'ids' in p || 'mode' in p || 'newCount' in p || 'all' in p) resetSearch();
		setParams(prev => ({...prev, ...p}));
		setPreview(undefined);
		setError('');
	}
	const attach = (ref: NovelRef) => {
		const filtered = chosen.filter(o => o.noteId !== ref.noteId || o.field !== ref.field || o.text !== ref.text);
		desk.updateSession({refs: [...filtered, ref]});
		setPane('chat');
		input.current?.focus();
	};
	const quote = (text: string) => {
		desk.updateSession({attachments: [...extras, {label: a('answer'), text, bookId: book.id}]});
		input.current?.focus();
	};
	function startNew(action: string, retainSubject = false) {
		resetSearch();
		const fresh = requestFor(book, retainSubject ? {step, noteId: params.noteId, key: params.field, selection: params.selection}
			: {step: state.step, noteId: desk.active?.id}, action);
		if (retainSubject) Object.assign(fresh, {model: params.model, creative: params.creative, pov: params.pov});
		setParams(fresh);
		setPane(fresh.mode === 'discuss' ? 'chat' : 'options');
		setPreview(undefined);
		setError('');
	}
	async function find() {
		setError('');
		setPending(true);
		resetSearch();
		const signal = new AbortController();
		ctrl.current = signal;
		try {
			const base = await desk.sync();
			const result = await searchNovel(base.book, {...request, retrieved: []}, query, ai.services, signal.signal);
			if (!signal.signal.aborted) setSearch(result);
		} catch (problem) {
			if (!signal.signal.aborted) setError(messageOf(problem));
		} finally { setPending(false); }
	}
	async function inspect(exclude: string[] = []) {
		setPending(true);
		setError('');
		try {
			const next = await ai.preview({...request, exclude}, search, history);
			setPreview(next);
		} catch (failure) {
			setPreview(undefined);
			setError(messageOf(failure));
		} finally { setPending(false); }
	}
	function submit() {
		if (!preview || pending || running) return;
		const bound = preview;
		setError('');
		try {
			void ai.generate(bound, id => {
				desk.updateSession({draft: '', refs: [], attachments: [], title: session.title
					|| session.draft.trim().slice(0, 26) || stepName(step)});
				setPreview(undefined);
				setPane('chat');
				setRefs([]);
				setSearch(undefined);
				if (mode !== 'discuss') onSelect(id);
			}).catch(desk.report);
		} catch (failure) { setError(messageOf(failure)); }
	}
	useEffect(() => {
		if (!hidden && !preview && pane === 'chat') input.current?.focus();
	}, [hidden, pane, preview, session.id]);
	useEffect(() => () => { if (!ai.running) ctrl.current?.abort(); }, [ai]);

	function startDrag(event: PointerEvent<HTMLElement>) {
		if (large || event.button !== 0) return;
		const box = win.current?.getBoundingClientRect();
		const parent = win.current?.parentElement?.getBoundingClientRect();
		if (!box || !parent) return;
		drag.current = {x: event.clientX, y: event.clientY, right: parent.right - box.right, bottom: parent.bottom - box.bottom};
		event.currentTarget.setPointerCapture(event.pointerId);
	}
	function move(event: PointerEvent<HTMLElement>) {
		const frame = win.current, point = drag.current;
		if (!frame?.parentElement || !point) return;
		const {parentElement: host} = frame;
		setPos({right: Math.max(0, Math.min(host.clientWidth - frame.offsetWidth, point.right + point.x - event.clientX)),
			bottom: Math.max(0, Math.min(host.clientHeight - frame.offsetHeight, point.bottom + point.y - event.clientY))});
	}
	useEffect(() => {
		const frame = win.current;
		if (!frame?.parentElement || hidden || !pos) return;
		const host = frame.parentElement;
		const observer = new ResizeObserver(() => {
			if (pos.right + frame.offsetWidth > host.clientWidth || pos.bottom + frame.offsetHeight > host.clientHeight) setPos(undefined);
		});
		observer.observe(host);
		return () => observer.disconnect();
	}, [hidden, pos]);

	return <aside aria-label={a('assistant')} hidden={hidden} ref={win} data-large={large}
		style={large ? undefined : pos} className="scribe-novel-assistant"
		onKeyDown={e => {
			if (e.defaultPrevented || isImeComposing(e.nativeEvent)) return;
			if (e.key === 'Escape') {
				e.stopPropagation();
				if (preview) setPreview(undefined);
				else if (pane !== 'chat') setPane('chat');
				else onClose();
			}
		}}>
		<header className="scribe-novel-assistant-top">
			<div className="scribe-novel-grip" title={a('move')} onPointerDown={startDrag} onPointerMove={move}
				onLostPointerCapture={() => { drag.current = null; }}>
				<Icon name="grip-vertical"/><Icon name="sparkles"/><strong>{a('assistant')}</strong>
			</div>
			<IconButton size="sm" variant="ghost" icon="plus" aria-label={a('new')} disabled={pending || running}
				onClick={() => { desk.changeSession(); startNew('discuss'); }}/>
			{pos && !large && <IconButton size="sm" variant="ghost" icon="locate" aria-label={a('reset')} onClick={() => setPos(undefined)}/>}
			<IconButton size="sm" variant="ghost" icon={large ? 'minimize-2' : 'maximize-2'}
				aria-label={a(large ? 'restore' : 'maximize')} onClick={() => setLarge(v => !v)}/>
			<IconButton size="sm" variant="ghost" icon="minus" aria-label={a('collapse')} onClick={onClose}/>
		</header>
		{!preview && <div className="scribe-novel-chat-head">
			<Select size="sm" value={session.id} disabled={pending || running} aria-label={a('chats')}
				onValueChange={id => { if (id) { desk.changeSession(id); startNew('discuss'); } }}>
				{state.sessions.map(c => <SelectOption key={c.id} value={c.id}>{c.title || a('session')}</SelectOption>)}
			</Select>
			<Button size="sm" variant="ghost" aria-pressed={pane === 'options'} onClick={() => setPane(pane === 'options' ? 'chat' : 'options')}>
				<Icon name="sliders-horizontal"/>{a('options')}
			</Button>
		</div>}
		<div className="scribe-novel-chat-feed" key={preview ? 'preview' : pane}>
			{preview ? <RequestPreview plan={preview.plan} book={book} exclude={ids => { void inspect(ids); }}/>
				: pane === 'chat' ? <ConversationLog cards={cards} quote={quote} onSelect={onSelect}/>
					: pane === 'options' ? <Options ai={ai} request={request} onChange={patch} history={history} onHistory={setHistory} onSettings={onSettings}/>
						: <div className="scribe-novel-form">
							<div className="scribe-novel-between">
								<strong>{a(pane === 'cite' ? 'reference' : 'lookup')}</strong>
								<IconButton size="sm" variant="ghost" icon="x" aria-label={t('close')} onClick={() => setPane('chat')}/>
							</div>
							<form className="scribe-novel-flex" onSubmit={e => {
								e.preventDefault();
								if (pane === 'search' && query.trim() && !pending) void find();
							}}>
								<Input type="search" value={query} placeholder={a(pane === 'cite' ? 'searchNote' : 'query')}
									onChange={e => setQuery(e.target.value)}/>
								{pane === 'search' && <Button size="sm" type="submit" disabled={!query.trim() || pending}>{a('search')}</Button>}
							</form>
							{pane === 'search' ? <>
								<small>{search?.message || a('lookHelp')}</small>
								{search?.refs.map((ref, i) => <label className="scribe-novel-check" key={i}>
									<Checkbox checked={refs.includes(ref)} onChange={e => setRefs(e.currentTarget.checked ? [...refs, ref] : refs.filter(r => r !== ref))}/>
									<span>{ref.label}<small>{ref.text}</small></span>
								</label>)}
							</> : <ReferencePicker book={book} query={query} request={params} onAdd={attach}/>}
						</div>}
		</div>
		{error && <div className="scribe-novel-alert" role="alert">{error}</div>}
		<div className="scribe-novel-compose">
			{!preview && <>
				<div className="scribe-novel-compose-tools">
					<Select size="sm" aria-label={a('actions')} value={mode} onValueChange={next => {
						if (next && next !== mode) startNew(next === 'full' ? 'generate' : next, !params.all && !params.ids && !params.newCount);
					}}>
						{modes.map(k => <SelectOption key={k} value={k}>{toolName(k)}</SelectOption>)}
						{memory && <SelectOption value="memory">{a(request.newFact ? 'fact' : 'memory')}</SelectOption>}
					</Select>
					<Button size="sm" variant="ghost" className="scribe-novel-target" onClick={() => setPane('options')}>{stepName(step)} · {target}</Button>
					{(step !== state.step || (params.noteId && params.noteId !== desk.active?.id)) && !memory &&
						<IconButton icon="locate-fixed" variant="ghost" size="sm" aria-label={a('current')}
							onClick={() => startNew(mode === 'full' ? 'generate' : mode)}/>}
				</div>
				<div className="scribe-novel-chips">
					{params.selection && <Button size="sm" title={params.selection.text} onClick={() => patch({selection: undefined})}>
						{params.selection.text ? a('selection') + ' · ' + params.selection.text.slice(0, 14) : a('append')}<Icon name="x"/>
					</Button>}
					{chosen.map((ref, i) => <Button size="sm" key={i} title={ref.text}
						onClick={() => desk.updateSession({refs: chosen.filter((_, j) => j !== i)})}>{ref.label || fieldName(ref.field)}<Icon name="x"/></Button>)}
					{extras.map((ref, i) => <Button size="sm" key={'a' + i} title={ref.text}
						onClick={() => desk.updateSession({attachments: extras.filter((_, j) => j !== i)})}>{ref.label}<Icon name="x"/></Button>)}
					{!memory && <>
						<Button size="sm" variant="ghost" onClick={() => { setQuery(''); setPane(pane === 'cite' ? 'chat' : 'cite'); }}>
							<Icon name="plus"/>{a('reference')}
						</Button>
						<Button size="sm" variant="ghost" onClick={() => { setQuery(''); setPane(pane === 'search' ? 'chat' : 'search'); }}>
							<Icon name="search"/>{a('lookup')}{refs.length ? ' · ' + refs.length : ''}
						</Button>
					</>}
				</div>
				<Textarea ref={input} rows={2} aria-label={a('request')} value={session.draft}
					placeholder={a(mode === 'discuss' ? 'empty' : 'direction')} onChange={e => desk.updateSession({draft: e.target.value})}
					onKeyDown={e => {
						if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isImeComposing(e.nativeEvent) && !pending && !running) {
							e.preventDefault();
							void inspect();
						}
					}}/>
			</>}
			<div className="scribe-novel-between">
				{preview ? <Button size="sm" variant="ghost" onClick={() => setPreview(undefined)}><Icon name="arrow-left"/>{t('back')}</Button>
					: <small>{pending ? a('run') : guidance}</small>}
				{running ? <Button size="sm" onClick={() => ai.stop()}><Icon name="square"/>{a('stop')}</Button>
					: <Button size="sm" variant="primary" disabled={pending || desk.busy || (mode === 'discuss' && !request.hint?.trim())
						|| !!preview?.plan.coverage && !(preview.plan.coverage.full || preview.plan.coverage.excerpts || preview.plan.coverage.records)}
						onClick={() => { if (preview) submit(); else void inspect(); }}>
						{a(preview ? 'send' : 'preview')}<Icon name={preview ? 'send' : 'arrow-up-right'}/>
					</Button>}
			</div>
		</div>
	</aside>;
}
