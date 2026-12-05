import { skillDiagnostic } from './skillDiagnostics';
import { tr } from '../locales/translate';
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
import { IconButton, errorText } from './dialog';

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/u;

export interface DetailActions {
	use: (name: string) => Promise<void>;
	remove: (name: string) => Promise<void>;
	restore: () => void;
	repair: () => Promise<void>;
}

export function sourceLabel(kind: LibrarySkill['source']['kind']) {
	return {
		builtin: tr('built-in'),
		agent: tr('agent-created'),
		local: tr('local'),
		system: tr('system-imported'),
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
		aria-label={tr('enable-name', { name: skill.name })} disabled={busy || Boolean(skill.error)} onCheckedChange={onToggle} />;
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
		<section className="scribe-skill-frontmatter" aria-label={tr('frontmatter')}>
			<strong className="scribe-skill-frontmatter-title">{tr('frontmatter')}</strong>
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
		<section className="scribe-skill-dependencies" aria-label={tr('skill-dependencies')}>
			<div className="scribe-skill-dependency-head">
				<strong>{tr('skill-dependencies')}</strong>
				<Button onClick={() => setVersion(version + 1)}><Icon name="refresh-cw" />{tr('recheck-dependencies')}</Button>
			</div>
			{!result && !error && <p role="status">{tr('checking-dependencies')}</p>}
			{error && <p role="alert">{error}</p>}
			{result?.map((item, i) => (
				<p key={i} className="scribe-skill-dependency">
					<span aria-label={item.ready ? tr('ready') : tr('not-ready')} className={item.ready ? 'is-ready' : 'is-missing'} />
					<strong>{item.name}</strong> <small>({item.detail}) {!item.ready && ({
						command: tr('install-this-command-line-tool-yourself-before-using-the'),
						'obsidian-plugin': tr('install-this-community-plugin-from-obsidian-settings-yourself'),
						'python-package': tr('install-this-python-package-yourself-before-using-the-skill'),
						mcp: tr('this-skill-needs-the-corresponding-tool-service'),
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
						<p className="scribe-skill-meta">{tr('imported-from')} · {skill.source.displayPath || skill.source.origin}</p>
					)}
				</div>
				<div className="scribe-skill-inline scribe-skill-detail-actions">
					<Button variant="ghost" disabled={busy || !valid || !skill.userInvocable} onClick={() => void actions.use(skill.name)}>
						<Icon name="play" />{tr('use-now')}
					</Button>
					<IconButton name="trash-2" label={tr('uninstall-skill-by-name', { name: skill.name })} disabled={busy} onClick={() => void actions.remove(skill.name)} />
				</div>
			</header>

			{valid && skill.dependencies.length > 0 && <Dependencies skill={skill} library={library} />}

			{(!valid || loadError) ? (
				<div className="scribe-skill-detail-error">
					<p role="alert" className="scribe-skill-error">{skill.error ? skillDiagnostic(skill.error) : loadError}</p>
					<Button onClick={() => builtin ? actions.restore() : void actions.repair()}>
						{builtin ? tr('add-built-in-skills') : tr('ask-agent-to-repair')}
					</Button>
				</div>
			) : loading ? (
				<p role="status">{tr('loading')}</p>
			) : parsed && (
				<div className="scribe-skill-detail-document">
					<FrontmatterSection entries={parsed.entries} raw={parsed.frontmatterRaw} />
					<MarkdownPreview app={app} markdown={parsed.body} sourcePath={SKILL_LIBRARY + '/' + skill.name + '/SKILL.md'} />
				</div>
			)}
		</div>
	);
}
