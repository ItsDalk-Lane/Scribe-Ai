import { loadPrism, Notice } from 'obsidian';
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { diffRows, type FileDiffHunk } from '../../fileDiff';
import { Button } from '../../ui/Button';
import { updateDisclosure } from '../../ui/Disclosure';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { setTooltip } from '../../ui/host/tooltip';
import { tr } from '../locales/translate';
import type { ChangedFile, ChangeTotals, FileLocation, FileOperation } from '../turnFileChanges';
import { uiText } from '../uiText';

export function FileName({ location }: { location: FileLocation }) {
	const path = location.full;
	const tooltip = useCallback((node: HTMLElement | null) => { if (node) setTooltip(node, path); }, [path]);
	return <bdi className="scribe-file-name" ref={tooltip}>{location.name}</bdi>;
}

function ChangeCount({ counts }: { counts: ChangeTotals }) {
	const { added, removed, unknown } = counts;
	return <span className="scribe-file-count">
		{added > 0 && <span className="is-add">+{added}</span>}
		{removed > 0 && <span className="is-remove">−{removed}</span>}
		{unknown > 0 && <span className="scribe-file-unknown" ref={node => {
			if (node) setTooltip(node, tr('file-diff-incomplete', { n: unknown }));
		}}>{added || removed ? tr('file-diff-partial') : '—'}</span>}
	</span>;
}

export function FileDisclosure({ className, label, heading, children, action, expanded, onToggle, state, initial = false }: {
	className: string; label?: string; heading: ReactNode; children: ReactNode; action?: ReactNode;
	state?: string; expanded?: boolean; onToggle?: () => void; initial?: boolean;
}) {
	const bodyId = useId();
	const labelId = useId();
	const [localOpen, setLocalOpen] = useState(initial);
	const open = expanded ?? localOpen;
	return <div className={className} data-state={state}>
		<div className="scribe-file-heading">
			{label && <span id={labelId} hidden>{label}</span>}
			<Button variant="ghost" className="scribe-file-toggle" aria-expanded={open} aria-controls={bodyId} aria-labelledby={label ? labelId : undefined}
				onClick={event => updateDisclosure(event.currentTarget, onToggle ?? (() => setLocalOpen(!open)))}>
				{heading}
				<span className="scribe-file-chevron"><Icon name="chevron-right" /></span>
			</Button>
			{open && action}
		</div>
		<div className="scribe-file-body" id={bodyId} hidden={!open}>{open && children}</div>
	</div>;
}

type PrismToken = string | { type: string; content: PrismToken | PrismToken[] };
interface Prism {
	languages: Record<string, unknown>;
	tokenize(text: string, grammar: unknown): PrismToken[];
}

function tokens(value: PrismToken | PrismToken[]): ReactNode {
	if (typeof value === 'string') return value;
	if (Array.isArray(value)) return value.map((token, i) => typeof token === 'string' ? token :
		<span key={i} className={`token ${token.type}`}>{tokens(token.content)}</span>);
	return <span className={`token ${value.type}`}>{tokens(value.content)}</span>;
}

const languages = new Map(Object.entries({
	ts: 'typescript', js: 'javascript', mjs: 'javascript', cjs: 'javascript', md: 'markdown', py: 'python',
	sh: 'bash', yml: 'yaml', html: 'markup', xml: 'markup', svg: 'markup', ipynb: 'json', rs: 'rust',
}));

function DiffPane({ diff, name }: { diff: FileDiffHunk[]; name: string }) {
	const text = uiText();
	const [prism, setPrism] = useState<Prism>();
	const extension = name.split('.').at(-1)?.toLowerCase() ?? '';
	const language = languages.get(extension) ?? extension;
	useEffect(() => {
		if (!language || typeof loadPrism !== 'function') return;
		let active = true;
		void loadPrism().then((value: Prism) => {
			if (active && Object.prototype.hasOwnProperty.call(value.languages, language)) setPrism(value);
		}).catch(() => {});
		return () => { active = false; };
	}, [language]);
	const groups = useMemo(() => diff.map(hunk => diffRows(hunk).map(row => {
		let content: ReactNode = row.text;
		if (prism && row.text.length <= 2_000) {
			try { content = tokens(prism.tokenize(row.text, prism.languages[language])); }
			catch { /* 未知语法或高亮失败时，仍逐行展示原文。 */ }
		}
		return { ...row, content };
	})), [diff, language, prism]);
	if (!groups.length) return <div className="scribe-file-unavailable">{text.chatDiffEmpty}</div>;
	return <div className="scribe-file-diff" role="region" aria-label={text.chatDiffChanges} tabIndex={0} dir="ltr">
		{groups.map((rows, i) => <div className="scribe-diff-hunk" key={i}>
			{rows.map((row, j) => <div key={j} className={`scribe-diff-line is-${row.kind}`}>
				<span className="scribe-diff-number">{row.newLine ?? row.oldLine}</span>
				<span className="scribe-diff-sign" aria-label={row.kind === 'remove' ? text.chatDiffRemoved : row.kind === 'add' ? text.chatDiffAdded : undefined}>
					{row.kind === 'remove' ? '−' : row.kind === 'add' ? '+' : ''}
				</span>
				<span className="scribe-diff-code">{row.content}{row.ending && <span className="scribe-diff-ending">
					{row.ending === 'none' ? text.chatDiffNoNewline : row.ending}
				</span>}</span>
			</div>)}
		</div>)}
	</div>;
}

async function copyDiff(operation: FileOperation) {
	const { diff, location } = operation;
	if (!diff) return;
	const patch = diff.map(hunk => {
		const added = hunk.lines.filter(line => line[0] === '+').length;
		const removed = hunk.lines.filter(line => line[0] === '-').length;
		const oldSize = hunk.lines.length - added;
		const newSize = hunk.lines.length - removed;
		const header = `@@ -${oldSize ? hunk.oldStart : 0},${oldSize} +${newSize ? hunk.newStart : 0},${newSize} @@\n`;
		return header + hunk.lines.map(line => line.endsWith('\n') ? line : line + '\n\\ No newline at end of file\n').join('');
	}).join('');
	try {
		await navigator.clipboard.writeText(`--- ${operation.action === 'created' ? '/dev/null' : location.full}\n+++ ${operation.action === 'deleted' ? '/dev/null' : location.full}\n${patch}`);
		new Notice(tr('copied'));
	} catch { new Notice(tr('file-diff-copy-failed')); }
}

export function FileOperationCard({ operation, expanded, onToggle, warning, children }: {
	operation: FileOperation; expanded?: boolean; onToggle?: () => void; warning?: ReactNode; children?: ReactNode;
}) {
	const { icon, toolLabel, counts, location, diff } = operation;
	const copy = tr('file-diff-copy');
	return <FileDisclosure className="scribe-tool-card scribe-file-operation" expanded={expanded} onToggle={onToggle}
		heading={<><Icon name={icon} />{toolLabel && <span>{toolLabel}</span>}<FileName location={location} /><ChangeCount counts={counts} />{warning}</>}
		action={Boolean(diff?.length) && <IconButton variant="ghost" size="sm" icon="copy" aria-label={copy} title={copy}
			onClick={() => void copyDiff(operation)} />}>
		{diff ? <DiffPane diff={diff} name={location.name} /> :
			<div className="scribe-file-unavailable">{tr('operation-recorded-content-diff-unavailable')}</div>}
		{children}
	</FileDisclosure>;
}

export function TurnFileSummary({ files, totals }: { files: ChangedFile[]; totals: ChangeTotals }) {
	return <FileDisclosure className="scribe-file-summary" initial
		heading={<><span>{files.length === 1 ? tr('file-diff-single') : tr('file-diff-total', { n: files.length })}</span>
			<ChangeCount counts={totals} /></>}>
		{files.map(({ location, counts, operations }) => <FileDisclosure key={location.full} className="scribe-file-entry"
			heading={<><Icon name="file-code" /><FileName location={location} />
				<bdi className="scribe-file-directory">{location.directory}</bdi><ChangeCount counts={counts} /></>}>
			{operations.map((operation, i) => <FileOperationCard key={i} operation={operation} />)}
		</FileDisclosure>)}
	</FileDisclosure>;
}
