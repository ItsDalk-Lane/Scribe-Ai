import { Component, MarkdownRenderer } from 'obsidian';
import type { App } from 'obsidian';
import { useEffect, useRef, useState } from 'react';
import { parseDocument } from 'yaml';
import { SKILL_LIBRARY } from '../../skills/library/SkillLibrary';
import type { LibrarySkill, ManagedSkillLibrary } from '../../skills/library/contracts';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Switch } from '../../ui/Switch';
import { IconButton, errorText, tr } from './dialog';

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/u;

export interface DetailActions {
	use: (name: string) => Promise<void>;
	remove: (name: string) => Promise<void>;
	restore: () => void;
	repair: () => Promise<void>;
}

export function sourceLabel(kind: LibrarySkill['source']['kind']) {
	return {
		builtin: tr('内置', 'Built-in'),
		agent: tr('Agent 创建', 'Agent created'),
		local: tr('本地', 'Local'),
		system: tr('系统导入', 'System imported'),
		github: 'GitHub',
	}[kind];
}

export function SkillIcon({ library, skill }: { library: ManagedSkillLibrary; skill: LibrarySkill }) {
	const [src, setSrc] = useState<string>();
	useEffect(() => {
		let live = true;
		setSrc(undefined);
		if (skill.icon) void library.readIcon(skill.name).then((value) => { if (live) setSrc(value); }).catch(() => {});
		return () => { live = false; };
	}, [skill.name, skill.icon, library]);
	return src ? <img className="scribe-skill-icon" src={src} alt="" /> : null;
}

export function SkillSwitch({ skill, busy, onToggle }: { skill: LibrarySkill; busy: boolean; onToggle: (enabled: boolean) => void }) {
	return <Switch checked={skill.enabled && !skill.error}
		aria-label={tr('启用', 'Enable') + ' ' + skill.name} disabled={busy || Boolean(skill.error)} onCheckedChange={onToggle} />;
}

interface FrontmatterEntry {
	key: string;
	value: unknown;
}

function splitSkillDocument(raw: string): { frontmatterRaw?: string; entries?: FrontmatterEntry[]; body: string } {
	const match = raw.match(FRONTMATTER_PATTERN);
	if (!match) return { body: raw };
	const frontmatterRaw = match[1] ?? '';
	const body = match[2] ?? '';
	try {
		const parsed = parseDocument(frontmatterRaw);
		if (parsed.errors.length === 0) {
			const data = parsed.toJSON() as unknown;
			if (data && typeof data === 'object' && !Array.isArray(data)) {
				return {
					frontmatterRaw,
					entries: Object.entries(data as Record<string, unknown>).map(([key, value]) => ({ key, value })),
					body,
				};
			}
		}
	} catch { /* 解析失败时回退展示原始前置属性文本 */ }
	return { frontmatterRaw, body };
}

function formatPrimitive(value: unknown): string {
	if (value === null || value === undefined) return '—';
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return String(value);
	return JSON.stringify(value);
}

function FrontmatterValue({ value }: { value: unknown }) {
	if (Array.isArray(value)) {
		if (!value.length) return <span className="scribe-skill-frontmatter-empty">[]</span>;
		const simple = value.every((item) => item === null || (typeof item !== 'object' && typeof item !== 'function'));
		if (simple) {
			return <div className="scribe-skill-frontmatter-tags">{value.map((item, index) => (
				<Badge key={index}>{formatPrimitive(item)}</Badge>
			))}</div>;
		}
		return <pre className="scribe-skill-frontmatter-raw">{JSON.stringify(value, null, 2)}</pre>;
	}
	if (value && typeof value === 'object') {
		const nested = Object.entries(value as Record<string, unknown>);
		if (!nested.length) return <span className="scribe-skill-frontmatter-empty">{'{}'}</span>;
		return (
			<dl className="scribe-skill-frontmatter-nested">
				{nested.map(([nestedKey, nestedValue]) => (
					<div key={nestedKey} className="scribe-skill-frontmatter-row">
						<dt>{nestedKey}</dt>
						<dd><FrontmatterValue value={nestedValue} /></dd>
					</div>
				))}
			</dl>
		);
	}
	return <span>{formatPrimitive(value)}</span>;
}

function FrontmatterSection({ entries, raw }: { entries?: FrontmatterEntry[]; raw?: string }) {
	if (!entries?.length && !raw?.trim()) return null;
	return (
		<section className="scribe-skill-frontmatter" aria-label={tr('前置属性', 'Frontmatter')}>
			<strong className="scribe-skill-frontmatter-title">{tr('前置属性', 'Frontmatter')}</strong>
			{entries?.length ? (
				<dl className="scribe-skill-frontmatter-list">
					{entries.map(({ key, value }) => (
						<div key={key} className="scribe-skill-frontmatter-row">
							<dt>{key}</dt>
							<dd><FrontmatterValue value={value} /></dd>
						</div>
					))}
				</dl>
			) : (
				<pre className="scribe-skill-frontmatter-raw">{raw}</pre>
			)}
		</section>
	);
}

function MarkdownPreview({ app, markdown, sourcePath }: { app: App; markdown: string; sourcePath: string }) {
	const host = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const slot = host.current;
		if (!slot) return;
		const el = slot.createDiv({ cls: 'markdown-rendered' });
		const owner = new Component();
		owner.load();
		void MarkdownRenderer.render(app, markdown, el, sourcePath, owner).catch(() => { el.textContent = markdown; });
		return () => { owner.unload(); el.remove(); };
	}, [app, markdown, sourcePath]);
	return <div ref={host} className="scribe-skill-preview" />;
}

function Dependencies({ skill, library }: { skill: LibrarySkill; library: ManagedSkillLibrary }) {
	const [result, setResult] = useState<Awaited<ReturnType<ManagedSkillLibrary['checkDependencies']>>>();
	const [error, setError] = useState('');
	const [version, setVersion] = useState(0);
	useEffect(() => {
		let live = true;
		setResult(undefined); setError('');
		void library.checkDependencies(skill.name).then((next) => { if (live) setResult(next); }).catch((e: unknown) => { if (live) setError(errorText(e)); });
		return () => { live = false; };
	}, [skill.name, library, version]);
	return (
		<section className="scribe-skill-dependencies" aria-label={tr('技能依赖', 'Skill dependencies')}>
			<div className="scribe-skill-dependency-head">
				<strong>{tr('技能依赖', 'Skill dependencies')}</strong>
				<Button onClick={() => setVersion(version + 1)}><Icon name="refresh-cw" />{tr('重新检测依赖', 'Recheck dependencies')}</Button>
			</div>
			{!result && !error && <p role="status">{tr('正在检测依赖…', 'Checking dependencies…')}</p>}
			{error && <p role="alert">{error}</p>}
			{result?.map((item, i) => (
				<p key={i} className="scribe-skill-dependency">
					<span aria-label={item.ready ? tr('就绪', 'Ready') : tr('未就绪', 'Not ready')} className={item.ready ? 'is-ready' : 'is-missing'} />
					<strong>{item.name}</strong> <small>({item.detail}) {!item.ready && ({
						command: tr('请先自行安装该命令行工具，再使用此技能。', 'Install this command-line tool yourself before using the skill.'),
						'obsidian-plugin': tr('请自行从 Obsidian 设置安装该社区插件。', 'Install this community plugin from Obsidian settings yourself.'),
						'python-package': tr('请先自行安装该 Python 包，再使用此技能。', 'Install this Python package yourself before using the skill.'),
						mcp: tr('此技能需要连接相应的工具服务。', 'This skill needs the corresponding tool service.'),
					})[skill.dependencies[i]?.type ?? 'command']}</small>
				</p>
			))}
		</section>
	);
}

/** 独立居中悬浮窗内的只读技能详情：展示完整 SKILL.md（含结构化前置属性与渲染正文），不提供编辑。 */
export function SkillDetails({ app, library, skill, busy, actions }: {
	app: App;
	library: ManagedSkillLibrary;
	skill: LibrarySkill;
	busy: boolean;
	actions: DetailActions;
}) {
	const [raw, setRaw] = useState<string>();
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState('');
	const builtin = skill.source.kind === 'builtin';
	const valid = !skill.error;

	useEffect(() => {
		let live = true;
		if (!valid) {
			setLoading(false);
			return;
		}
		setLoading(true);
		setLoadError('');
		void library.readFile(skill.name, 'SKILL.md').then((content) => {
			if (!live) return;
			setRaw(content);
			setLoading(false);
		}, (cause: unknown) => {
			if (!live) return;
			setLoadError(errorText(cause));
			setLoading(false);
		});
		return () => { live = false; };
	}, [library, skill.name, valid]);

	const parsed = raw !== undefined ? splitSkillDocument(raw) : undefined;

	return (
		<div className="scribe-skill-detail scribe-skill-dialog-body">
			<header className="scribe-skill-detail-head">
				<div className="scribe-skill-detail-heading">
					<div className="scribe-skill-inline">
						<SkillIcon skill={skill} library={library} />
						<h3>{skill.displayName || skill.name}</h3>
						<Badge>{sourceLabel(skill.source.kind)}</Badge>
					</div>
					{(skill.source.displayPath || skill.source.origin) && (
						<p className="scribe-skill-meta">{tr('导入来源', 'Imported from')} · {skill.source.displayPath || skill.source.origin}</p>
					)}
				</div>
				<div className="scribe-skill-inline scribe-skill-detail-actions">
					<Button variant="ghost" disabled={busy || !valid || !skill.userInvocable} onClick={() => void actions.use(skill.name)}>
						<Icon name="play" />{tr('立即使用', 'Use now')}
					</Button>
					<IconButton name="trash-2" label={tr('卸载', 'Uninstall') + ' ' + skill.name} disabled={busy} onClick={() => void actions.remove(skill.name)} />
				</div>
			</header>

			{valid && skill.dependencies.length > 0 && <Dependencies skill={skill} library={library} />}

			{(!valid || loadError) ? (
				<div className="scribe-skill-detail-error">
					<p role="alert" className="scribe-skill-error">{skill.error || loadError}</p>
					<Button onClick={() => builtin ? actions.restore() : void actions.repair()}>
						{builtin ? tr('添加内置技能', 'Add built-in skills') : tr('让 Agent 修复', 'Ask Agent to repair')}
					</Button>
				</div>
			) : loading ? (
				<p role="status">{tr('正在读取…', 'Loading…')}</p>
			) : parsed && (
				<div className="scribe-skill-detail-document">
					<FrontmatterSection entries={parsed.entries} raw={parsed.frontmatterRaw} />
					<MarkdownPreview app={app} markdown={parsed.body} sourcePath={SKILL_LIBRARY + '/' + skill.name + '/SKILL.md'} />
				</div>
			)}
		</div>
	);
}
