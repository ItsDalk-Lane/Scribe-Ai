import { useMemo, useState } from 'react';
import { Modal } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { KnowledgeConfigPatch } from '../orchestration/knowledge';
import { knowledgeChangeRequiresReview, type KnowledgeChangeReview } from '../orchestration/knowledgeHost';
import { SCRIBE_DATA_DIRECTORY } from '../orchestration/storage/paths';
import { memoryRoots } from '../orchestration/settings/legacyMemory';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { DialogActions, DialogBody, DialogLayout } from '../ui/DialogLayout';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/IconButton';
import { Input } from '../ui/Input';
import { SegmentedRadio } from '../ui/SegmentedRadio';
import { createModalContentRoot } from '../ui/host/createModalContentRoot';
import { confirmAction } from './ConfirmModal';
import { formatReviewCost, formatUsd } from './knowledgeFormat';
import {
	buildScopeTree,
	filterScopeTree,
	isExcludedByDirectory,
	isExclusionBlocked,
	isFileExcluded,
	isFolderExcluded,
	isLargeScopeFolder,
	isScopeDirectoryBlocked,
	previewScopeCounts,
	readVaultScopeFiles,
	scopeSearchExpandedFolders,
	toggleScopeExclusion,
	type KnowledgeScopeDraft,
	type ScopePathOptions,
	type ScopeTreeNode,
} from './knowledgeScopeUi';
import { tr } from './locales/translate';

const CATEGORY_KINDS = ['markdown', 'text', 'pdf', 'docx', 'xlsx'] as const;
const KIND_LABELS = {
	markdown: 'knowledge-kind-markdown',
	text: 'knowledge-kind-text',
	pdf: 'knowledge-kind-pdf',
	docx: 'knowledge-kind-docx',
	xlsx: 'knowledge-kind-xlsx',
} as const;
const ROLE_LABELS = {
	extraction: 'knowledge-review-role-extraction',
	deep: 'knowledge-review-role-deep',
	embedding: 'knowledge-review-role-embedding',
} as const;

export function confirmKnowledgeAction(plugin: ScribeAiPlugin, title: string, message: string, confirmText: string, cancelText = tr('cancel')): Promise<boolean> {
	return new Promise((resolve) => {
		let accepted = false;
		confirmAction(plugin.app, {
			title,
			message,
			confirmText,
			cancelText,
			onConfirm: () => { accepted = true; },
			onClose: () => resolve(accepted),
		});
	});
}

function ScopeTreeItem({ node, draft, onChange, isExpanded, onToggle }: {
	node: ScopeTreeNode;
	draft: KnowledgeScopeDraft;
	onChange: (next: KnowledgeScopeDraft) => void;
	isExpanded: (node: ScopeTreeNode) => boolean;
	onToggle: (path: string, expanded: boolean) => void;
}) {
	const folder = node.kind === 'folder';
	const ancestorExcluded = draft.excludeDirectories.some((directory) =>
		directory !== node.path && isExcludedByDirectory(node.path, [directory]));
	const checked = folder ? isFolderExcluded(node.path, draft) : isFileExcluded(node.path, draft);
	const blocked = isExclusionBlocked(node.path, node.kind, draft);
	const scopeBlocked = folder && isScopeDirectoryBlocked(node.path, draft);
	const selectedScope = folder && draft.scope.kind === 'directory' && draft.scope.path === node.path;
	const expandable = folder && node.children.length > 0;
	const expanded = expandable && isExpanded(node);
	return <li className="scribe-knowledge-tree-node">
		<div className="scribe-knowledge-tree-row"
			data-scope={selectedScope ? 'true' : undefined}
			data-excluded={checked ? 'true' : undefined}>
			<div className="scribe-knowledge-tree-left">
				<span className="scribe-knowledge-tree-chevron-slot">
					{expandable && <IconButton icon={expanded ? 'chevron-down' : 'chevron-right'} variant="ghost" size="sm"
						aria-label={tr(expanded ? 'knowledge-scope-collapse' : 'knowledge-scope-expand', { path: node.path })}
						aria-expanded={expanded} onClick={() => onToggle(node.path, !expanded)} />}
				</span>
				{folder
					? <SegmentedRadio name="knowledge-scope" value={node.path}
						checked={selectedScope}
						disabled={scopeBlocked}
						aria-label={tr('knowledge-scope-set-scope', { path: node.path })}
						onChange={() => onChange({ ...draft, scope: { kind: 'directory', path: node.path } })}>
						<Icon name="folder" className="scribe-knowledge-tree-icon" />
						<span className="scribe-knowledge-tree-label"><bdi>{node.name}</bdi></span>
						{selectedScope && <Badge tone="active">{tr('knowledge-scope-current')}</Badge>}
					</SegmentedRadio>
					: <span className="scribe-knowledge-tree-name">
						<span className="scribe-knowledge-tree-radio-spacer" aria-hidden="true" />
						<Icon name="file-text" className="scribe-knowledge-tree-icon" />
						<span className="scribe-knowledge-tree-label"><bdi>{node.name}</bdi></span>
					</span>}
			</div>
			<Checkbox aria-label={tr('knowledge-scope-exclude', { path: node.path })}
				checked={checked} disabled={blocked || ancestorExcluded}
				title={blocked ? tr('knowledge-scope-exclude-blocked') : undefined}
				onChange={() => onChange(toggleScopeExclusion(draft, { path: node.path, kind: node.kind }))} />
		</div>
		{expanded && <ul className="scribe-knowledge-tree-children">
			{node.children.map((child) => <ScopeTreeItem key={child.path} node={child} draft={draft} onChange={onChange}
				isExpanded={isExpanded} onToggle={onToggle} />)}
		</ul>}
	</li>;
}

export interface ScopePickerContentProps {
	files: readonly string[];
	folders: readonly string[];
	initial: KnowledgeScopeDraft;
	options?: ScopePathOptions;
	onApply: (draft: KnowledgeScopeDraft) => void;
	onCancel: () => void;
}

export function ScopePickerContent({ files, folders, initial, options = {}, onApply, onCancel }: ScopePickerContentProps) {
	const [draft, setDraft] = useState<KnowledgeScopeDraft>(() => ({
		scope: { ...initial.scope }, excludeDirectories: [...initial.excludeDirectories],
		excludeFiles: [...initial.excludeFiles], categories: { ...initial.categories },
	}));
	const [query, setQuery] = useState('');
	const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(() => new Map());
	const tree = useMemo(() => buildScopeTree(folders, files), [folders, files]);
	const searching = query.trim().length > 0;
	const shown = useMemo(() => filterScopeTree(tree, query), [tree, query]);
	const searchExpanded = useMemo(() => scopeSearchExpandedFolders(tree, query), [tree, query]);
	const counts = useMemo(() => previewScopeCounts(files, draft, options), [files, draft, options]);
	const exclusions = [...draft.excludeDirectories, ...draft.excludeFiles];
	const vaultSelected = draft.scope.kind === 'vault';
	const isExpanded = (node: ScopeTreeNode) => {
		if (searching && searchExpanded.has(node.path)) return true;
		const explicit = toggled.get(node.path);
		if (explicit !== undefined) return explicit;
		return !isLargeScopeFolder(node);
	};
	const toggleExpanded = (path: string, expanded: boolean) => {
		setToggled((current) => new Map(current).set(path, expanded));
	};
	return <DialogLayout className="scribe-ui scribe-source-dialog scribe-knowledge-scope-dialog">
		<div className="scribe-knowledge-scope-toolbar">
			<Input type="search" className="scribe-knowledge-scope-search"
				aria-label={tr('knowledge-scope-search')} placeholder={tr('knowledge-scope-search')}
				value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
			<Button size="sm" disabled={vaultSelected}
				onClick={() => setDraft({ ...draft, scope: { kind: 'vault' } })}>
				{tr('knowledge-scope-reset-vault')}
			</Button>
		</div>
		<div className="scribe-knowledge-tree-box">
			<div className="scribe-knowledge-tree-head" aria-hidden="true">
				<span>{tr('knowledge-scope-column-scope')}</span>
				<span>{tr('knowledge-scope-column-exclude')}</span>
			</div>
			<DialogBody className="scribe-knowledge-tree-body">
				<ul className="scribe-knowledge-tree scribe-knowledge-tree-root">
					<li className="scribe-knowledge-tree-node">
						<div className="scribe-knowledge-tree-row" data-scope={vaultSelected ? 'true' : undefined}>
							<div className="scribe-knowledge-tree-left">
								<span className="scribe-knowledge-tree-chevron-slot" aria-hidden="true" />
								<SegmentedRadio name="knowledge-scope" value="__vault__"
									checked={vaultSelected}
									onChange={() => setDraft({ ...draft, scope: { kind: 'vault' } })}>
									<Icon name="folder-root" className="scribe-knowledge-tree-icon" />
									<span className="scribe-knowledge-tree-label">{tr('knowledge-scope-vault-option')}</span>
									{vaultSelected && <Badge tone="active">{tr('knowledge-scope-current')}</Badge>}
								</SegmentedRadio>
							</div>
						</div>
					</li>
					{!tree.length
						? <li className="scribe-knowledge-tree-empty"><p className="scribe-source-help">{tr('knowledge-scope-empty')}</p></li>
						: shown.length
							? shown.map((node) => <ScopeTreeItem key={node.path} node={node} draft={draft} onChange={setDraft}
								isExpanded={isExpanded} onToggle={toggleExpanded} />)
							: <li className="scribe-knowledge-tree-empty"><p className="scribe-source-help">{tr('knowledge-scope-no-matches')}</p></li>}
				</ul>
			</DialogBody>
		</div>
		<div className="scribe-knowledge-scope-categories">
			<span className="scribe-source-help">{tr('knowledge-category')}</span>
			<div className="scribe-knowledge-type-chips">
				{CATEGORY_KINDS.map((kind) => {
					const checked = draft.categories[kind];
					return <label key={kind} className="scribe-knowledge-type-chip" data-checked={checked ? 'true' : undefined}>
						<Checkbox checked={checked}
							onChange={(event) => setDraft({
								...draft,
								categories: { ...draft.categories, [kind]: event.currentTarget.checked },
							})} />
						<Icon name="check" className="scribe-knowledge-type-check" />
						<span>{tr(KIND_LABELS[kind])}</span>
					</label>;
				})}
			</div>
		</div>
		{exclusions.length > 0 && <div className="scribe-source-chips scribe-knowledge-exclusions">
			{exclusions.map((path) => {
				const directory = draft.excludeDirectories.includes(path);
				const blocked = isExclusionBlocked(path, directory ? 'folder' : 'file', draft);
				return <Button key={(directory ? 'd:' : 'f:') + path} size="sm" disabled={blocked}
					onClick={() => setDraft(toggleScopeExclusion(draft, { path, kind: directory ? 'folder' : 'file' }))}>
					<bdi>{path}</bdi><Icon name="x" />
				</Button>;
			})}
		</div>}
		<div className="scribe-knowledge-dialog-foot">
			<span className="scribe-source-help scribe-knowledge-foot-status" role="status">{tr('knowledge-scope-preview', counts)}</span>
			<DialogActions>
				<Button onClick={onCancel}>{tr('cancel')}</Button>
				<Button variant="primary" onClick={() => onApply(draft)}>{tr('knowledge-scope-apply')}</Button>
			</DialogActions>
		</div>
	</DialogLayout>;
}

export function openKnowledgeScopePicker(plugin: ScribeAiPlugin, initial: KnowledgeScopeDraft): Promise<KnowledgeScopeDraft | undefined> {
	const modal = new Modal(plugin.app).setTitle(tr('knowledge-scope-title'));
	modal.modalEl.addClass('scribe-knowledge-modal');
	modal.modalEl.addClass('scribe-knowledge-scope');
	const root = createModalContentRoot(modal, plugin.app.keymap);
	const roots = memoryRoots(plugin.services.settings.memory);
	const entries = readVaultScopeFiles(plugin.app.vault, SCRIBE_DATA_DIRECTORY, roots);
	const options: ScopePathOptions = {
		configDir: plugin.app.vault.configDir,
		pluginDataDir: SCRIBE_DATA_DIRECTORY,
		memoryRoots: roots,
	};
	return new Promise((resolve) => {
		let settled = false;
		const finish = (value: KnowledgeScopeDraft | undefined) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		modal.onClose = () => {
			root.unmount();
			finish(undefined);
		};
		modal.onOpen = () => root.render(<ScopePickerContent
			files={entries.files} folders={entries.folders} initial={initial} options={options}
			onCancel={() => modal.close()}
			onApply={(draft) => { finish(draft); modal.close(); }}
		/>);
		modal.open();
	});
}

function receiverModel(review: KnowledgeChangeReview, role: 'extraction' | 'deep' | 'embedding'): string {
	const descriptor = review.receivers.find((item) => item.role === role);
	const choice = role === 'embedding' ? review.candidate.embeddingModel : role === 'extraction' ? review.candidate.extractionModel : review.candidate.deepModel ?? review.candidate.extractionModel;
	if (!choice) return tr('knowledge-review-unavailable');
	const descriptorModel = descriptor?.providerId || descriptor?.model
		? (descriptor.providerId ? descriptor.providerId + ' / ' + descriptor.model : descriptor.model)
		: '';
	return descriptorModel || (choice.providerId ? choice.providerId + ' / ' + choice.model : choice.model);
}

function receiverAddress(review: KnowledgeChangeReview, role: 'extraction' | 'deep' | 'embedding'): string {
	const descriptor = review.receivers.find((item) => item.role === role);
	if (!descriptor?.available) return tr('knowledge-review-unavailable');
	return descriptor.address || tr('knowledge-review-receiver-local');
}

export interface KnowledgeReviewContentProps {
	review: KnowledgeChangeReview;
	onConfirm: () => Promise<void>;
	onCancel: () => void;
}

export function KnowledgeReviewContent({ review, onConfirm, onCancel }: KnowledgeReviewContentProps) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const prescan = review.prescan;
	const extractionCost = prescan.extraction.cost;
	const embeddingCost = prescan.embedding.cost;
	const totalCost = formatReviewCost(extractionCost, embeddingCost);
	const costText = (cost: number | null) => cost === null ? tr('knowledge-review-cost-unknown') : formatUsd(cost);
	const availableReceivers = review.receivers.filter((item) => item.available);
	const remote = availableReceivers.filter((item) => !item.local).map((item) => item.address).filter(Boolean);
	const addresses = [...new Set(remote)].join(' · ');
	const isLocalOnly = remote.length === 0 && availableReceivers.length > 0 && availableReceivers.length === review.receivers.length;
	const impactText = remote.length > 0
		? tr('knowledge-review-impact-remote', { addresses })
		: isLocalOnly
			? tr('knowledge-review-impact-local')
			: tr('knowledge-review-unavailable');
	const hasWarnings = prescan.parseFailures > 0 || prescan.skipped > 0 || prescan.diagnostics.length > 0;
	const confirmLabel = review.enable && !review.candidate.enabled
		? tr('knowledge-review-confirm-enable')
		: review.candidate.enabled
			? tr('knowledge-review-confirm-authorize')
			: tr('knowledge-review-confirm');
	const submit = async () => {
		if (busy) return;
		setBusy(true);
		setError('');
		try {
			await onConfirm();
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : tr('knowledge-review-error'));
		} finally {
			setBusy(false);
		}
	};
	return <DialogLayout className="scribe-ui scribe-source-dialog scribe-knowledge-review-dialog">
		<DialogBody className="scribe-knowledge-review-body">
			<div className="scribe-knowledge-review-banner" data-tone={isLocalOnly ? 'local' : 'remote'} role="note">
				<Icon name={isLocalOnly ? 'shield-check' : 'alert-triangle'} />
				<div className="scribe-knowledge-review-banner-body">
					<div className="scribe-knowledge-review-banner-title">{impactText}</div>
					<div className="scribe-source-help">{tr('knowledge-review-intro')}</div>
					{!isLocalOnly && <div className="scribe-source-help">{tr('knowledge-review-chat-impact')}</div>}
				</div>
			</div>

			<div className="scribe-knowledge-review-kpis">
				<div className="scribe-knowledge-review-kpi">
					<span className="scribe-knowledge-stat-label">{tr('knowledge-review-kpi-docs')}</span>
					<span className="scribe-knowledge-stat-value">{prescan.documents.toLocaleString()}</span>
				</div>
				<div className="scribe-knowledge-review-kpi">
					<span className="scribe-knowledge-stat-label">{tr('knowledge-review-kpi-chunks')}</span>
					<span className="scribe-knowledge-stat-value">{prescan.chunks.toLocaleString()}</span>
					<span className="scribe-knowledge-kpi-sub">{tr('knowledge-review-kpi-unique', { unique: prescan.uniqueChunks.toLocaleString() })}</span>
				</div>
				<div className="scribe-knowledge-review-kpi">
					<span className="scribe-knowledge-stat-label">{tr('knowledge-review-kpi-requests')}</span>
					<span className="scribe-knowledge-stat-value">{prescan.extraction.requests.toLocaleString()}</span>
					<span className="scribe-knowledge-kpi-sub">{tr('knowledge-review-kpi-requests-sub', {
						requests: prescan.extraction.requests.toLocaleString(),
						texts: prescan.embedding.texts.toLocaleString(),
					})}</span>
					{prescan.extraction.requests < prescan.extraction.requestsBeforeBatching && <span className="scribe-knowledge-kpi-sub">{tr('knowledge-review-kpi-batched', {
						before: prescan.extraction.requestsBeforeBatching.toLocaleString(),
					})}</span>}
				</div>
				<div className="scribe-knowledge-review-kpi">
					<span className="scribe-knowledge-stat-label">{tr('knowledge-review-kpi-total')}</span>
					<span className="scribe-knowledge-stat-value">{totalCost ?? tr('knowledge-review-cost-partial-short')}</span>
				</div>
			</div>

			{hasWarnings && <div className="scribe-knowledge-review-warn" role="status">
				<Icon name="alert-circle" />
				<span>{tr('knowledge-review-warnings', {
					failures: prescan.parseFailures,
					skipped: prescan.skipped,
					diagnostics: prescan.diagnostics.length,
				})}</span>
			</div>}

			<div className="scribe-knowledge-review-card">
				<div className="scribe-knowledge-review-card-head">
					<span>{tr('knowledge-review-cost-section')}</span>
				</div>
				<table className="scribe-knowledge-table scribe-knowledge-review-table">
					<tbody>
						<tr>
							<td className="scribe-knowledge-col-role">{tr('knowledge-review-role-extraction')}</td>
							<td>{tr('knowledge-review-extraction-tokens', {
								input: prescan.extraction.inputTokens.toLocaleString(),
								output: prescan.extraction.outputTokens.toLocaleString(),
							})}</td>
							<td className="scribe-knowledge-col-num">{costText(extractionCost)}</td>
						</tr>
						<tr>
							<td className="scribe-knowledge-col-role">{tr('knowledge-review-role-embedding')}</td>
							<td>{tr('knowledge-review-embedding-tokens-short', {
								tokens: prescan.embedding.tokens.toLocaleString(),
							})}</td>
							<td className="scribe-knowledge-col-num">{costText(embeddingCost)}</td>
						</tr>
					</tbody>
				</table>
				<p className="scribe-source-help scribe-knowledge-review-card-note">{tr('knowledge-review-embedding-note')}</p>
			</div>

			<div className="scribe-knowledge-review-card">
				<div className="scribe-knowledge-review-card-head">
					<span>{tr('knowledge-review-receivers')}</span>
					<span className="scribe-knowledge-group-meta">{tr('knowledge-limits-summary', {
						concurrency: review.limits.concurrency,
						rpm: review.limits.requestsPerMinute,
						tokens: review.limits.monthlyTokens.toLocaleString(),
					})}</span>
				</div>
				<table className="scribe-knowledge-table scribe-knowledge-review-table">
					<tbody>
						{(['extraction', 'deep', 'embedding'] as const).map((role) => {
							const descriptor = review.receivers.find((item) => item.role === role);
							const tone = !descriptor?.available ? 'error' : descriptor.local ? 'done' : 'stopped';
							const badgeText = !descriptor?.available
								? tr('knowledge-review-unavailable')
								: descriptor.local
									? tr('knowledge-review-receiver-local')
									: tr('knowledge-review-receiver-remote');
							return <tr key={role}>
								<td className="scribe-knowledge-col-role">{tr(ROLE_LABELS[role])}</td>
								<td className="scribe-knowledge-receiver-cell">
									<div className="scribe-knowledge-receiver-model"><bdi>{receiverModel(review, role)}</bdi></div>
									<div className="scribe-knowledge-receiver-addr"><bdi>{receiverAddress(review, role)}</bdi></div>
								</td>
								<td className="scribe-knowledge-col-num"><Badge tone={tone}>{badgeText}</Badge></td>
							</tr>;
						})}
					</tbody>
				</table>
			</div>
			{error && <p className="scribe-knowledge-error-line" role="alert">{error}</p>}
		</DialogBody>
		<div className="scribe-knowledge-dialog-foot">
			<span className="scribe-source-help scribe-knowledge-foot-status">{tr('knowledge-review-pause-note')}</span>
			<DialogActions>
				<Button onClick={onCancel} disabled={busy}>{tr('cancel')}</Button>
				<Button variant="primary" disabled={busy} onClick={() => void submit()}>{confirmLabel}</Button>
			</DialogActions>
		</div>
	</DialogLayout>;
}

export function openKnowledgeReviewModal(plugin: ScribeAiPlugin, review: KnowledgeChangeReview): Promise<boolean> {
	const modal = new Modal(plugin.app).setTitle(tr('knowledge-review-title'));
	modal.modalEl.addClass('scribe-knowledge-modal');
	modal.modalEl.addClass('scribe-knowledge-review');
	const root = createModalContentRoot(modal, plugin.app.keymap);
	return new Promise((resolve) => {
		let accepted = false;
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			plugin.services.knowledge.discardReview(review.token);
			resolve(accepted);
		};
		modal.onClose = () => {
			root.unmount();
			finish();
		};
		modal.onOpen = () => root.render(<KnowledgeReviewContent
			review={review}
			onCancel={() => modal.close()}
			onConfirm={async () => {
				await plugin.services.knowledge.confirmReview(review.token);
				accepted = true;
				modal.close();
			}}
		/>);
		modal.open();
	});
}

/** 统一入口：需要确认时先本机预扫并等待明确确认；缩小范围等安全改动即时生效。 */
export async function requestKnowledgeChange(
	plugin: ScribeAiPlugin,
	patch: KnowledgeConfigPatch,
	options: { enable?: boolean } = {},
): Promise<boolean> {
	const host = plugin.services.knowledge;
	if (!host) return false;
	await host.start();
	const current = host.requireService().getConfig();
	if (!knowledgeChangeRequiresReview(current, patch, options)) {
		await host.applyConfig(patch);
		return true;
	}
	const review = await host.prepareReview(patch, options);
	return openKnowledgeReviewModal(plugin, review);
}
