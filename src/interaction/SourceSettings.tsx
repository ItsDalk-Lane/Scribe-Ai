import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Modal, Notice } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { builtinRef, sameRef, type EmbeddingRef } from '../orchestration/semantic/backend';
import type { Corpus } from '../orchestration/semantic/engine';
import { grantsConsent, sourceConsent, type SourcePreferences } from '../orchestration/semantic/preferences';
import { includedNote } from '../orchestration/semantic/sourceIndex';
import { Button } from '../ui/Button';
import { IconButton } from '../ui/IconButton';
import { Icon } from '../ui/Icon';
import { Checkbox } from '../ui/Checkbox';
import { Input } from '../ui/Input';
import { Switch } from '../ui/Switch';
import { Select, SelectOption } from '../ui/Select';
import { DialogLayout, DialogActions, DialogBody } from '../ui/DialogLayout';
import { createModalContentRoot } from '../ui/host/createModalContentRoot';
import { tr } from './locales/translate';
import { confirmRetrieval, sourceLabel } from './retrievalUi';
import { openMemories } from './MemoryManager';
import { memoryRoots } from '../orchestration/memory/settings';

function Row({ title, info, children }: { title: string; info?: string; children: ReactNode }) {
	// 与其他设置页使用同一套宿主设置项结构：说明文字由设置页的说明图标接管。
	return <div className="setting-item">
		<div className="setting-item-info"><div className="setting-item-name">{title}</div>
			{info && <div className="setting-item-description">{info}</div>}</div>
		<div className="setting-item-control">{children}</div>
	</div>;
}

function ScopePicker({ plugin, close, apply }: {
	plugin: ScribeAiPlugin; close: () => void; apply: (paths: string[]) => Promise<boolean>;
}) {
	const [initial] = useState(() => plugin.services.localSearch.config.exclude);
	const [removed, setRemoved] = useState(initial);
	const [query, setQuery] = useState('');
	const [limit, setLimit] = useState(60);
	const [pending, setPending] = useState(false);
	const roots = () => memoryRoots(plugin.services.settings.memory);
	const { files, folders } = useMemo(() => {
		const files = plugin.app.vault.getMarkdownFiles().map(file => file.path).filter(path => includedNote(path, [], plugin.app.vault.configDir, roots()));
		const folders = new Set<string>();
		for (const file of files) {
			let path = file;
			while (path.lastIndexOf('/') > 0) { path = path.slice(0, path.lastIndexOf('/')); folders.add(path); }
		}
		return { files: files.sort(), folders: [...folders].sort() };
	}, [plugin]);
	const matches = [...folders, ...files].filter(path => path.toLowerCase().includes(query.trim().toLowerCase()));
	const counts = files.reduce((n, path) => {
		const old = includedNote(path, initial, undefined, roots()), chosen = includedNote(path, removed, undefined, roots());
		if (chosen) n.n++;
		if (chosen && !old) n.added++;
		if (!chosen && old) n.out++;
		return n;
	}, { n: 0, added: 0, out: 0 });
	const toggle = (path: string) => setRemoved(old => old.includes(path) ? old.filter(item => item !== path) : [...old, path]);
	return <DialogLayout className="scribe-ui scribe-source-dialog">
		<Input type="search" aria-label={tr('source-filter-scope')} placeholder={tr('source-filter-scope')}
			value={query} onChange={event => { setQuery(event.currentTarget.value); setLimit(60); }} />
		<div className="scribe-source-help" role="status">{tr('source-scope-count', counts)}</div>
		{!!removed.length && <div className="scribe-source-chips">{removed.map(path => <Button key={path} size="sm"
			aria-label={tr('source-remove-path', { path })} onClick={() => toggle(path)}><bdi>{path}</bdi><Icon name="x" /></Button>)}</div>}
		<DialogBody>
			{matches.slice(0, limit).map(path => {
				const parentExcluded = removed.some(parent => path.startsWith(parent + '/'));
				return <label key={path} className="scribe-source-path">
					<Checkbox checked={parentExcluded || removed.includes(path)} disabled={parentExcluded} onChange={() => toggle(path)} />
					<Icon name={folders.includes(path) ? 'folder' : 'file-text'}/><bdi>{path}</bdi>
				</label>;
			})}
			{matches.length > limit && <Button variant="ghost" onClick={() => setLimit(limit + 60)}>{tr('source-more')}</Button>}
		</DialogBody>
		<DialogActions><Button onClick={close}>{tr('cancel')}</Button>
			<Button variant="primary" disabled={pending} onClick={() => {
				setPending(true);
				void apply(removed).then(ok => { if (ok) close(); }).finally(() => setPending(false));
			}}>{tr('source-apply')}</Button>
		</DialogActions>
	</DialogLayout>;
}

function chooseScope(plugin: ScribeAiPlugin, apply: (paths: string[]) => Promise<boolean>) {
	const modal = new Modal(plugin.app).setTitle(tr('local-search-exclude'));
	const root = createModalContentRoot(modal, plugin.app.keymap);
	modal.onClose = () => root.unmount();
	modal.onOpen = () => root.render(<ScopePicker plugin={plugin} apply={apply} close={() => modal.close()} />);
	modal.open();
}

function IndexStatus({ plugin, source }: { plugin: ScribeAiPlugin; source: Corpus }) {
	const index = plugin.services.retrieval[source];
	const [, refresh] = useState(0);
	useEffect(() => {
		const timer = window.setInterval(() => { if (index.config.enabled) refresh(n => n + 1); }, 1100);
		return () => window.clearInterval(timer);
	}, [index]);
	const status = index.status, memory = source === 'chats';
	const issue = status.issue;
	const account = index.budget;
	const label = !index.config.enabled ? tr('source-disabled') : issue && ['quota', 'budget', 'meter', 'rate-limit'].includes(issue)
		? tr('source-paused') : issue ? tr('source-keyword')
		: status.busy ? tr('source-indexing') : status.errors ? tr('source-failed') : tr('source-current');
	const completed = memory ? status.completed : status.completedNotes;
	const total = memory ? status.messages : Math.max(status.sources, status.expected);
	const { usage } = status;
	const bytes = status.vectorBytes;
	const size = bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB';
	const hints = status.usage.unreported ? tr('source-no-usage') : '';
	const progress = tr('source-progress', { vectors: status.vectors.toLocaleString(), count: status.count.toLocaleString(),
		pending: memory ? Math.max(0, status.messages - completed - status.failedMessages) : status.pending,
		failed: memory ? status.failedMessages + status.errors : status.errors, size });
	return <div className="scribe-index-progress">
		<div className="setting-item">
			<div className="setting-item-info"><div className="setting-item-name">{label}</div>
				<div className="setting-item-description">{memory
					? tr('source-complete-chats', { ready: completed, total, sessions: status.sources })
					: tr('source-complete-notes', { ready: completed, total })}</div></div>
			<div className="setting-item-control">{completed} / {total}</div>
		</div>
		<progress aria-label={tr(`index-${source}`)} value={status.vectors} max={Math.max(1, status.count)} />
		<div className="scribe-settings-description">{progress}</div>
		{issue && <div className="scribe-settings-description">{tr(`source-${issue}`)}</div>}
		{status.resumeAt && <div className="scribe-settings-description">{tr('source-resume-at', { time: new Date(status.resumeAt).toLocaleString() })}</div>}
		{account && <div className="scribe-settings-description">{tr('source-account-use', { used: account.tokens.toLocaleString(),
			limit: account.monthlyTokens.toLocaleString(), estimated: account.estimated.toLocaleString(), rpm: account.requestsPerMinute })}</div>}
		{account?.go && <div className="scribe-settings-description">{tr('source-go-used', account.go)}</div>}
		{usage.calls > 0 && <div className="scribe-settings-description">{tr('source-stat', { calls: usage.calls, texts: usage.texts,
			usage: index.target?.local && !usage.tokens ? tr('source-local-usage') : [usage.tokens ? usage.tokens + ' tokens' : '', hints].filter(Boolean).join(' · ') })}</div>}
	</div>;
}

const refId = (ref: EmbeddingRef) => JSON.stringify([ref.providerId, ref.model]);

export function SourcePanel({ plugin, source }: { plugin: ScribeAiPlugin; source: Corpus }) {
	const { retrieval, embeddings } = plugin.services;
	const [revision, refresh] = useState(0);
	const [busy, setBusy] = useState(false);
	const memory = source === 'chats';
	const index = retrieval[source];
	const config = index.config;
	useEffect(() => {
		let live = true;
		const rerender = () => { if (live) refresh(v => v + 1); };
		const unsubscribe = retrieval.subscribe(rerender);
		void embeddings.builtin.inspect().then(rerender);
		return () => { live = false; unsubscribe(); };
	}, [retrieval, embeddings]);
	const models = useMemo(() => embeddings.options(), [embeddings, revision]);
	const selection = models.find(value => sameRef(config.model, value));
	const builtin = sameRef(config.model, builtinRef);
	const missing = builtin && embeddings.builtin.installed === false;
	const name = sourceLabel(source);
	const update = async (change: Partial<SourcePreferences>, action?: 'rebuild' | 'clear', force = false) => {
		if (busy) return false;
		setBusy(true);
		try {
			const next = { ...index.config, ...change };
			const target = embeddings.target(next.model);
			const widened = index.config.exclude.some(path => !next.exclude.includes(path));
			if (action || change.enabled === false) {
				const title = action === 'clear' ? tr('source-clear') : action === 'rebuild' ? tr('local-search-rebuild') : tr('source-stop');
				const hint = action === 'clear' ? tr('source-clear-hint') : action === 'rebuild'
					? tr('source-rebuild-hint', { n: index.status.count }) : tr('source-stop-info');
				if (!await confirmRetrieval(plugin, title + ' · ' + name, hint, title)) return false;
			}
			if (next.enabled && !action && target && grantsConsent(change, widened, force, index.authorized)) {
				if (change.model && index.status.vectors && !sameRef(change.model, config.model)
					&& !await confirmRetrieval(plugin, tr('source-model'), tr('source-model-switch', { n: index.status.vectors, services: name }), tr('save'))) return false;
				change.consent = sourceConsent(source, next, embeddings);
			}
			await retrieval.configure(source, change, action);
			return true;
		} catch { new Notice(tr('source-save-error')); return false; }
		finally { setBusy(false); }
	};
	if (!retrieval.initialized) return <div className="scribe-ui">{retrieval.migrationFailed
		? <Button onClick={() => void retrieval.initialize().catch(() => new Notice(tr('source-storage')))}>{tr('source-retry-migration')}</Button>
		: tr('source-indexing')}</div>;
	const description = missing ? tr('source-uninstalled') : !selection ? tr('source-missing') : selection.restricted ? tr('source-restricted')
		: selection.local ? tr('source-local') : tr('source-remote', { host: new URL(selection.endpoint).host });
	const open = (page: 'advanced' | 'models') => { void plugin.openSettingsPage(page).catch(() => new Notice(tr('open-scribe-ai-from-obsidian-settings'))); };
	const setting = (key: 'enabled' | 'archived', label: string, info: string) =>
		<Row title={label} info={info}><Switch aria-label={label} checked={config[key]} disabled={busy}
			onCheckedChange={checked => { void update({ [key]: checked }); }} /></Row>;
	return <div className="scribe-ui scribe-source-panel">
		<section className="scribe-settings-group">
			<div className="scribe-settings-group-title">{name}</div>
			{setting('enabled', tr(`enable-${source}`), tr(`source-${source}`))}
			<Row title={tr('source-model')} info={description}>
				{missing ? <Button onClick={() => open('advanced')}>{tr('source-advanced')}</Button>
					: !selection || selection.restricted ? <Button onClick={() => open('models')}>{tr('source-open-models')}</Button>
					: config.enabled && !index.authorized && <Button disabled={busy} onClick={() => void update({}, undefined, true)}>{tr('source-authorize')}</Button>}
				<Select className="dropdown scribe-source-model-select" aria-label={name + ' · ' + tr('source-model')} value={refId(config.model)} disabled={busy} onValueChange={id => {
					const model = models.find(entry => refId(entry) === id);
					if (model && !model.restricted) void update({ model: { providerId: model.providerId, model: model.model } });
				}}>
					{!selection && <SelectOption value={refId(config.model)} disabled>{config.model.model || tr('source-missing')}</SelectOption>}
					{models.map(m => <SelectOption key={refId(m)} value={refId(m)} disabled={m.restricted} icon={m.providerId ? 'boxes' : 'cpu'}>{m.label + (m.restricted ? ' · ' + tr('embedding-blocked') : '')}</SelectOption>)}
				</Select>
			</Row>
			{memory ? setting('archived', tr('source-archive'), tr('source-archive-info')) :
				<Row title={tr('local-search-exclude')} info={config.exclude.join(' · ') || tr('source-empty-scope')}>
					<Button disabled={busy} onClick={() => chooseScope(plugin, paths => update({ exclude: paths }))}>{tr('source-scope')}</Button>
				</Row>}
		</section>
		<section className="scribe-settings-group">
			<div className="scribe-settings-group-title">{tr(`index-${source}`)}</div>
			<IndexStatus plugin={plugin} source={source}/>
			{memory && <Row title={tr('memory-controls')} info={tr('memory-actions')}>
				<Button onClick={() => openMemories(plugin, { tab: 'history' })}>{tr('memory-manage')}</Button>
			</Row>}
			<Row title={tr('source-maintenance')}>
				{!selection?.restricted && !!(index.status.issue || index.status.errors) && <Button disabled={!config.enabled || busy}
					onClick={() => void retrieval.retryIndex(source).catch(() => new Notice(tr('source-save-error')))}>{tr('source-retry')}</Button>}
				<IconButton icon="refresh-cw" variant="ghost" disabled={!config.enabled || busy}
					aria-label={tr('source-update')} title={tr('source-update')} onClick={() => void index.start().catch(() => new Notice(tr('source-storage')))} />
				<Button disabled={!config.enabled || busy || selection?.restricted} onClick={() => void update({}, 'rebuild')}>{tr('local-search-rebuild')}</Button>
				<Button variant="danger" disabled={busy} onClick={() => void update({}, 'clear')}>{tr('source-clear')}</Button>
			</Row>
		</section>
	</div>;
}
