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
import { confirmSkill, errorText, IconButton, openSkillDialog, SaveReview, tr } from './dialog';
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
	return openSkillDialog(app, tr('确认技能草稿', 'Review skill draft'), (done, active) => <SaveReview
		initialContent={initialContent} sharedDirectories={sharedDirectories} label={tr('保存', 'Save')} commit={save} done={done} signal={active}>
		<p>{tr('请检查完整草稿。选择保存后才会安装这项技能。', 'Review the complete draft. The skill is installed when you choose Save.')}</p>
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
			if (!await confirmSkill(app, tr('启用并使用技能', 'Enable and use skill'), tr('打开聊天前启用 ', 'Enable before opening a chat: ') + skill.name + '？', tr('启用并使用', 'Enable and use'), controller.current.signal)) return;
			await library.setEnabled(skill.name, true); await changed();
		}
		const draft = kind === 'create' ? tr('请帮我创建一个技能。', 'Help me create a skill.') : skill.defaultPrompt || ('$' + skill.name + ' ');
		await plugin.openSkillChat({ kind, skillId: skill.path, draft });
		settingsHost(app)?.close();
	};
	const repair = async (skill: LibrarySkill) => {
		await plugin.openSkillChat({ kind: 'repair', skillId: skill.path, draft: tr('请修复这个技能。', 'Please repair this skill.') + '\n' + skill.path + '\n' + (skill.error ?? tr('无法打开技能文件。', 'The skill file could not be opened.')) });
		settingsHost(app)?.close();
	};
	const uninstall = async (skill: LibrarySkill): Promise<boolean> => {
		const builtin = skill.source.kind === 'builtin';
		const revision = await library.revision(skill.name);
		if (!await confirmSkill(app, tr('卸载 ', 'Uninstall ') + skill.name + '？',
			builtin ? tr('将移除此内置技能和配套文件。之后可通过“添加内置技能”重新安装。', 'This removes the built-in skill and supporting files. Add built-in skills can reinstall it.')
				: tr('将永久删除已安装的技能文件夹和配套文件，保留原始导入来源。', 'This permanently removes the installed folder and its supporting files. The original source is kept.'),
			tr('卸载', 'Uninstall'), controller.current.signal)) return false;
		await library.remove(skill.name, revision);
		SkillEditorSession.discard(library, skill.name); await changed(); new Notice(tr('技能已卸载', 'Skill uninstalled'));
		return true;
	};
	const toggle = (skill: LibrarySkill, enabled: boolean) => perform(async () => { await library.setEnabled(skill.name, enabled); await changed(); });
	function show(which: 'restore' | 'system' | 'local') {
		// The native dialog blurs the menu item before its React content can receive focus.
		skipMenuReturnFocus.current = true;
		setMenu(false);
		const title = which === 'restore' ? tr('添加内置技能', 'Add built-in skills') : which === 'system' ? tr('系统搜索', 'System search') : tr('本地导入', 'Local import');
		void openSkillDialog(app, title, (done, signal) => {
			const props = { app, library, signal, changed };
			return which === 'restore' ? <RestoreBuiltins {...props} /> : which === 'system' ? <SystemImport {...props} /> : <LocalImport signal={signal} done={done} select={(path) => {
				void perform(async () => {
					const active = controller.current.signal;
					const preview = await library.previewLocal(path, 'local', active);
					try {
						if (!active.aborted && await openPackageReview(app, preview, (_, review) => library.install(preview, review), active)) {
							await changed();
							new Notice(tr('已导入技能', 'Skill imported'));
						}
					} finally { library.discard(preview); }
				});
			}} />;
		}, controller.current.signal);
	}
	async function currentSkill(name: string) {
		const found = (await library.list()).find((item) => item.name === name);
		if (!found) throw new Error(tr('技能已变化，请刷新列表。', 'The skill has changed. Refresh the list.'));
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
			<header className="scribe-skill-toolbar"><strong>{tr('技能', 'Skills')} <span className="scribe-skill-meta">{rows.length}</span></strong>
				<div className="scribe-skill-search"><Input type="text" ref={searchInput} aria-label={tr('搜索技能', 'Search skills')} placeholder={tr('搜索技能…', 'Search skills…')}
					value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
					{query && <SharedIconButton className="scribe-skill-search-clear" icon="circle-x" size="sm" variant="ghost"
						aria-label={tr('清除搜索', 'Clear search')} onClick={() => { setQuery(''); searchInput.current?.focus(); }} />}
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
						trigger={<Button ref={menuTrigger} variant="primary" className="scribe-skill-add-trigger"><Icon name="plus" />{tr('添加技能', 'Add skill')}<Icon name="chevron-down" /></Button>}>
						<MenuItem onClick={() => { setMenu(false); void perform(async () => {
							const creator = (await library.list()).find((item) => item.name === 'skill-creator' && item.source.kind === 'builtin' && !item.error && item.userInvocable);
							if (!creator) throw new Error(tr('请先通过“添加内置技能”恢复内置的 skill-creator 技能。', 'Add the built-in skill-creator first.'));
							await launch(creator, 'create');
						}); }}>{tr('Agent 创建', 'Create with Agent')}</MenuItem>
						<MenuItem onClick={() => show('system')}>{tr('系统搜索', 'System search')}</MenuItem>
						<MenuItem onClick={() => show('local')}>{tr('本地导入', 'Local import')}</MenuItem>
						{hasRestorableBuiltins && <MenuItem onClick={() => show('restore')}>{tr('添加内置技能', 'Add built-in skills')}</MenuItem>}
					</Menu></div></header>
			{(busy || loading) && <p role="status">{busy ? tr('正在更新技能…', 'Updating skills…') : tr('正在读取…', 'Loading…')}</p>}
			{attention && <p className="scribe-skill-meta" role="status">{tr('部分内置技能需要处理。打开“添加内置技能”可查看名称冲突或本地修改。', 'Some built-in skills need attention. Open Add built-in skills to review conflicts or local changes.')}</p>}
			{(budget.shortened || budget.omitted.length > 0 || (budget.listed ?? 0) > 0) && <p className="scribe-skill-meta" role="status">{
				budget.omitted.length ? tr('模型可见目录已省略以下技能', 'Skills omitted from the model-visible catalog') + ' · ' + budget.omitted.join(', ')
					: budget.shortened ? tr('模型可见目录已缩短技能描述。', 'Descriptions in the model-visible catalog have been shortened.')
						: tr('模型可见目录正常，共 ', 'Model-visible catalog: ') + budget.listed + tr(' 项。', ' skills.')
			}</p>}
			<section className="scribe-skill-list" aria-label={tr('您的技能', 'Your skills')}>{filtered.map((skill) => <div key={skill.path} className="scribe-skill-card">
				<Button variant="ghost" className="scribe-skill-summary" onClick={() => openDetails(skill)}>
					<span className="scribe-skill-inline"><SkillIcon skill={skill} library={library} />
						<strong onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>{skill.displayName || skill.name}</strong>
						<span className="scribe-setting-help" tabIndex={0} role="img" aria-label={skill.error || skill.shortDescription || skill.description}
							ref={(element) => { if (element) setTooltip(element, skill.error || skill.shortDescription || skill.description, HELP_TOOLTIP); }}><Icon name="circle-help" /></span>
						<Badge>{sourceLabel(skill.source.kind)}</Badge>
					</span>
				</Button>
				<div className="scribe-skill-inline"><IconButton label={tr('立即使用 ', 'Use now: ') + skill.name} name="play" disabled={busy || Boolean(skill.error) || !skill.userInvocable} onClick={() => void perform(() => launch(skill, 'use'))} />
					<SkillSwitch skill={skill} busy={busy} onToggle={(enabled) => void toggle(skill, enabled)} /><IconButton label={tr('卸载 ', 'Uninstall ') + skill.name} name="trash-2" disabled={busy} onClick={() => void perform(async () => { await uninstall(skill); })} /></div>
			</div>)}
			{!loading && !filtered.length && (rows.length ? <EmptyState>{tr('没有符合搜索条件的技能。', 'No skills match your search.')}</EmptyState>
				: <EmptyState as="div" className="scribe-skill-empty"><Icon name="layout-grid" />{tr('暂无技能', 'No skills yet')}</EmptyState>)}</section>
			{stale.length > 0 && <p role="status" className="scribe-skill-meta">{tr('以下技能已超过 90 天未使用', 'Not used in over 90 days')} · {stale.map((s) => s.name).join(', ')}</p>}
		</section>
	</div>;
}
