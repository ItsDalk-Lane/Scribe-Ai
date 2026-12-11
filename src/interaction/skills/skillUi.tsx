import { skillDiagnostic } from './skillDiagnostics';
import { existingContentText } from '../uiLanguage';
import { tr } from '../locales/translate';
import { Notice, setTooltip } from 'obsidian';
import type { App, Modal } from 'obsidian';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type ScribeAiPlugin from '../../main';
import type { ImportPreview, LibrarySkill } from '../../skills/library/contracts';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton as SharedIconButton } from '../../ui/IconButton';
import { Input } from '../../ui/Input';
import { Menu, MenuItem } from '../../ui/Menu';
import { PortalProvider } from '../../ui/host/PortalProvider';
import { updateOverflowTitle } from '../overflowTitle';
import { HELP_TOOLTIP } from '../settingsHelp';
import { confirmSkill, errorText, IconButton, openSkillDialog, SaveReview } from './dialog';
import { LocalImport, openPackageReview, RestoreBuiltins, SystemImport } from './importDialogs';
import { SkillDetails, SkillIcon, SkillSwitch, sourceLabel } from './skillDetails';
import { SkillEditorSession } from './editorDraft';
import { renderSkillPreferences } from './generalSettings';

function SkillPreferences({ plugin }: { plugin: ScribeAiPlugin }) {
	const host = useRef<HTMLDivElement>(null);
	useEffect(() => { if (host.current) renderSkillPreferences(plugin, host.current); }, [plugin]);
	return <div ref={host} className="scribe-skill-preferences" />;
}

export function openSkillDraftReview(app: App, initialContent: string, save: (content: string, target?: string) => Promise<void>, signal?: AbortSignal, sharedDirectories?: readonly string[]) {
	return openSkillDialog(app, tr('review-skill-draft'), (done, active) => <SaveReview
		initialContent={initialContent} sharedDirectories={sharedDirectories} label={tr('save')} commit={save} done={done} signal={active}>
		<p>{tr('review-the-complete-draft-the-skill-is-installed-when')}</p>
	</SaveReview>, signal);
}
export function openGithubSkillReview(app: App, preview: ImportPreview, install: (target?: string) => Promise<void>, signal?: AbortSignal, sharedDirectories?: readonly string[]) {
	return openPackageReview(app, preview, install, signal, sharedDirectories);
}

function settingsHost(app: App) {
	return (app as App & { setting?: Pick<Modal, 'close'> & { scope?: Modal['scope'] } }).setting;
}

export interface SkillPageHandle { beforeLeave: () => Promise<void>; dispose: () => void }
export function renderSkillSettings(plugin: ScribeAiPlugin, container: HTMLElement, warning: (count: number) => void): SkillPageHandle {
	container.classList.add('scribe-ui');
	const root = createRoot(container);
	const leave = { current: null as (() => Promise<void>) | null };
	const closeMenu = { current: null as (() => void) | null };
	const { app } = plugin;
	const parentScope = settingsHost(app)?.scope;
	root.render(<PortalProvider root={container} keyboard={parentScope ? { keymap: app.keymap, parentScope } : undefined}>
		<SkillPage plugin={plugin} leave={leave} closeMenu={closeMenu} warning={warning} />
	</PortalProvider>);
	return {
		beforeLeave: async () => { closeMenu.current?.(); await leave.current?.(); },
		dispose: () => {
			root.unmount();
			container.classList.remove('scribe-ui');
		},
	};
}
function SkillPage({ plugin, leave, closeMenu, warning }: {
	plugin: ScribeAiPlugin; leave: { current: (() => Promise<void>) | null };
	closeMenu: { current: (() => void) | null }; warning: (count: number) => void;
}) {
	const { app } = plugin;
	const registry = plugin.services.orchestration.skills;
	const { library } = registry;
	const [rows, setRows] = useState<LibrarySkill[]>([]);
	const [query, setQuery] = useState('');
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(true);
	const [attention, setAttention] = useState(false);
	const [hasRestorableBuiltins, setHasRestorableBuiltins] = useState(false);
	const [budget, setBudget] = useState<{ omitted: string[]; shortened: boolean; listed?: number }>(() => registry.budgetStatus());
	const lastBudget = useRef(registry.budgetStatus());
	const notifying = useRef(false);
	const [menu, setMenu] = useState(false);
	const menuTrigger = useRef<HTMLButtonElement>(null);
	const menuPopup = useRef<HTMLDivElement>(null);
	const skipMenuReturnFocus = useRef(false);
	useImperativeHandle(closeMenu, () => () => {
		skipMenuReturnFocus.current = true;
		setMenu(false);
	}, []);
	useEffect(() => {
		leave.current = null;
	}, [leave]);
	const controller = useRef<AbortController>(new AbortController());
	const host = useRef<HTMLDivElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);
	const generation = useRef(0);
	const lock = useRef(false);
	async function refresh() {
		const current = ++generation.current;
		try {
			const [skills, status] = await Promise.all([library.list(), library.builtinStatus()]);
			if (controller.current.signal.aborted || current !== generation.current) return;
			setRows(skills); warning(skills.filter((s) => Boolean(s.error)).length);
			setAttention(status.some((s) => s.status === 'missing' || s.status === 'modified' || s.status === 'conflict'));
			setHasRestorableBuiltins(status.some((s) => s.status !== 'installed'));
			lastBudget.current = registry.budgetStatus();
			setBudget(lastBudget.current);
			setLoading(false);
		} catch (cause) {
			if (current === generation.current && !controller.current.signal.aborted) { setLoading(false); setError(errorText(cause)); }
		}
	}
	useEffect(() => {
		const active = new AbortController();
		controller.current = active;
		const win = host.current?.ownerDocument.defaultView;
		const update = () => { void refresh(); };
		update();
		const unsubscribe = registry.subscribe(() => {
			const next = registry.budgetStatus();
			if (lastBudget.current !== next) { lastBudget.current = next; setBudget(next); }
			else if (!notifying.current) update();
		});
		win?.addEventListener('focus', update);
		return () => { active.abort(); unsubscribe(); win?.removeEventListener('focus', update); };
	}, [registry]);
	async function changed() {
		notifying.current = true;
		try { registry.notify(); } finally { notifying.current = false; }
		await refresh();
	}
	async function perform(operation: () => Promise<void>) {
		if (lock.current || controller.current.signal.aborted) return;
		lock.current = true; setBusy(true); setError('');
		try { await operation(); }
		catch (cause) { if (!controller.current.signal.aborted) setError(errorText(cause)); }
		finally { lock.current = false; if (!controller.current.signal.aborted) setBusy(false); }
	}
	const launch = async (skill: LibrarySkill, kind: 'use' | 'create') => {
		if (!skill.enabled) {
			if (!await confirmSkill(app, tr('enable-and-use-skill'), tr('enable-skill-before-opening-chat', { name: skill.name }), tr('enable-and-use'), controller.current.signal)) return;
			await library.setEnabled(skill.name, true); await changed();
		}
		const draft = kind === 'create' ? existingContentText('请帮我创建一个技能。', 'Help me create a skill.') : skill.defaultPrompt || ('$' + skill.name + ' ');
		await plugin.openSkillChat({ kind, skillId: skill.path, draft });
		settingsHost(app)?.close();
	};
	const repair = async (skill: LibrarySkill) => {
		await plugin.openSkillChat({ kind: 'repair', skillId: skill.path, draft: existingContentText('请修复这个技能。', 'Please repair this skill.') + '\n' + skill.path + '\n' + (skill.error ?? existingContentText('无法打开技能文件。', 'The skill file could not be opened.')) });
		settingsHost(app)?.close();
	};
	const uninstall = async (skill: LibrarySkill): Promise<boolean> => {
		const builtin = skill.source.kind === 'builtin';
		const revision = await library.revision(skill.name);
		if (!await confirmSkill(app, tr('uninstall-skill-confirmation', { name: skill.name }),
			builtin ? tr('this-removes-the-built-in-skill-and-supporting-files')
				: tr('this-permanently-removes-the-installed-folder-and-its-supporting'),
			tr('uninstall'), controller.current.signal)) return false;
		await library.remove(skill.name, revision);
		SkillEditorSession.discard(library, skill.name); await changed(); new Notice(tr('skill-uninstalled'));
		return true;
	};
	const toggle = (skill: LibrarySkill, enabled: boolean) => perform(async () => { await library.setEnabled(skill.name, enabled); await changed(); });
	function show(which: 'restore' | 'system' | 'local') {
		// The native dialog blurs the menu item before its React content can receive focus.
		skipMenuReturnFocus.current = true;
		setMenu(false);
		const title = which === 'restore' ? tr('add-built-in-skills') : which === 'system' ? tr('system-search') : tr('local-import');
		void openSkillDialog(app, title, (done, signal) => {
			const props = { app, library, signal, changed };
			return which === 'restore' ? <RestoreBuiltins {...props} /> : which === 'system' ? <SystemImport {...props} /> : <LocalImport signal={signal} done={done} select={(path) => {
				void perform(async () => {
					const active = controller.current.signal;
					const preview = await library.previewLocal(path, 'local', active);
					try {
						if (!active.aborted && await openPackageReview(app, preview, (_, review) => library.install(preview, review), active)) {
							await changed();
							new Notice(tr('skill-imported'));
						}
					} finally { library.discard(preview); }
				});
			}} />;
		}, controller.current.signal, which === 'system' ? 'scribe-skill-system-import' : undefined);
	}
	async function currentSkill(name: string) {
		const found = (await library.list()).find((item) => item.name === name);
		if (!found) throw new Error(tr('the-skill-has-changed-refresh-the-list'));
		return found;
	}
	function openDetails(skill: LibrarySkill) {
		void openSkillDialog(app, skill.displayName || skill.name, (done) => (
			<SkillDetails app={app} library={library} skill={skill} busy={busy} actions={{
				use: (name) => perform(async () => {
					await launch(await currentSkill(name), 'use');
					done();
				}),
				remove: (name) => perform(async () => {
					if (await uninstall(await currentSkill(name))) done();
				}),
				repair: () => perform(async () => {
					await repair(skill);
					done();
				}),
				restore: () => {
					done();
					show('restore');
				},
			}} />
		), controller.current.signal, 'scribe-skill-detail-modal');
	}
	const term = query.trim().toLocaleLowerCase();
	const filtered = rows.filter((s) => [s.name, s.displayName, s.description, s.shortDescription, s.error].some((value) => value?.toLocaleLowerCase().includes(term)))
		.sort((a, b) => Number(Boolean(a.error)) - Number(Boolean(b.error)) || a.name.localeCompare(b.name));
	const stale = rows.filter((s) => !s.error && s.usage.lastUsedAt && Date.now() - s.usage.lastUsedAt > 90 * 86400000);
	return <div ref={host} className="scribe-skill-page">
		{error && <p role="alert" className="scribe-skill-error">{error}</p>}
		<SkillPreferences plugin={plugin} />
		<section className="scribe-settings-group scribe-skill-library">
			<header className="scribe-skill-toolbar"><strong>{tr('skills')} <span className="scribe-skill-meta">{rows.length}</span></strong>
				<div className="scribe-skill-search"><Input type="text" ref={searchInput} aria-label={tr('search-skills')} placeholder={tr('skill-ui-search-skills')}
					value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
					{query && <SharedIconButton className="scribe-skill-search-clear" icon="circle-x" size="sm" variant="ghost"
						aria-label={tr('clear-search')} onClick={() => { setQuery(''); searchInput.current?.focus(); }} />}
					<Icon name="search" /></div>
				<div className="scribe-skill-actions">
					<Menu open={menu} ref={menuPopup} onOpenChange={(open, { reason }) => {
						if (open) skipMenuReturnFocus.current = false;
						else if (reason === 'outside-press' || reason === 'focus-out') skipMenuReturnFocus.current = true;
						setMenu(open);
					}} finalFocus={() => {
						const trigger = menuTrigger.current;
						if (skipMenuReturnFocus.current || !trigger?.isConnected) return false;
						const { activeElement, body } = trigger.ownerDocument;
						return activeElement === body || activeElement === trigger || Boolean(menuPopup.current?.contains(activeElement));
					}} disabled={busy} side="bottom" align="end" sideOffset={4} className="scribe-skill-add-menu"
						trigger={<Button ref={menuTrigger} variant="primary" className="scribe-skill-add-trigger"><Icon name="plus" />{tr('add-skill')}<Icon name="chevron-down" /></Button>}>
						<MenuItem onClick={() => { setMenu(false); void perform(async () => {
							const creator = (await library.list()).find((item) => item.name === 'skill-creator' && item.source.kind === 'builtin' && !item.error && item.userInvocable);
							if (!creator) throw new Error(tr('add-the-built-in-skill-creator-first'));
							await launch(creator, 'create');
						}); }}>{tr('create-with-agent')}</MenuItem>
						<MenuItem onClick={() => show('system')}>{tr('system-search')}</MenuItem>
						<MenuItem onClick={() => show('local')}>{tr('local-import')}</MenuItem>
						{hasRestorableBuiltins && <MenuItem onClick={() => show('restore')}>{tr('add-built-in-skills')}</MenuItem>}
					</Menu></div></header>
			{(busy || loading) && <p role="status">{busy ? tr('updating-skills') : tr('loading')}</p>}
			{attention && <p className="scribe-skill-meta" role="status">{tr('some-built-in-skills-need-attention-open-add-built')}</p>}
			{(budget.shortened || budget.omitted.length > 0 || (budget.listed ?? 0) > 0) && <p className="scribe-skill-meta" role="status">{
				budget.omitted.length ? tr('skills-omitted-from-the-model-visible-catalog', { names: budget.omitted.join(', ') })
					: budget.shortened ? tr('descriptions-in-the-model-visible-catalog-have-been-shortened')
						: tr('model-visible-skill-count', { count: budget.listed ?? 0 })
			}</p>}
			<section className="scribe-skill-list" aria-label={tr('your-skills')}>{filtered.map((skill) => <div key={skill.path} className="scribe-skill-card">
				<Button variant="ghost" className="scribe-skill-summary" onClick={() => openDetails(skill)}>
					<span className="scribe-skill-inline"><SkillIcon skill={skill} library={library} />
						<strong onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>{skill.displayName || skill.name}</strong>
						<span className="scribe-setting-help" tabIndex={0} role="img" aria-label={skill.error ? skillDiagnostic(skill.error) : skill.shortDescription || skill.description}
							ref={(element) => { if (element) setTooltip(element, skill.error ? skillDiagnostic(skill.error) : skill.shortDescription || skill.description, HELP_TOOLTIP); }}><Icon name="circle-help" /></span>
						<Badge>{sourceLabel(skill.source.kind)}</Badge>
					</span>
				</Button>
				<div className="scribe-skill-inline"><IconButton label={tr('use-skill-by-name', { name: skill.name })} name="play" disabled={busy || Boolean(skill.error) || !skill.userInvocable} onClick={() => void perform(() => launch(skill, 'use'))} />
					<SkillSwitch skill={skill} busy={busy} onToggle={(enabled) => void toggle(skill, enabled)} /><IconButton label={tr('uninstall-skill-by-name', { name: skill.name })} name="trash-2" disabled={busy} onClick={() => void perform(async () => { await uninstall(skill); })} /></div>
			</div>)}
			{!loading && !filtered.length && (rows.length ? <EmptyState>{tr('no-skills-match-your-search')}</EmptyState>
				: <EmptyState as="div" className="scribe-skill-empty"><Icon name="layout-grid" />{tr('no-skills-yet')}</EmptyState>)}</section>
			{stale.length > 0 && <p role="status" className="scribe-skill-meta">{tr('not-used-in-over-90-days')} · {stale.map((s) => s.name).join(', ')}</p>}
		</section>
	</div>;
}
