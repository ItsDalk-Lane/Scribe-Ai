import { createHash } from 'node:crypto';
import { setImmediate as nextImmediate } from 'node:timers/promises';
import {
	compareResidents, recordBudgetCard, planRecallBlock, planResidentBlock, recallSectionText, residentSectionText,
	type BudgetCard,
} from './budget';
import type { MemoryV2BudgetOverflow, MemoryV2BudgetPreview } from './types';
import { checkedDirectSources, directSourcesReady, dependenciesReady } from './dependencies';
import { isRoundMemoryDisabled, normalizeRecipientBinding, recipientMatches } from './grants';
import { evaluateTaskGrant as evaluateGrant } from './grantsOps';
import { actorOf, libraryIdOf, metaNumber, recordScopeAccess, settingsViewFor, workspaceBindingFor } from './internal';
import { MEMORY_V2_BUDGET_VERSION, MEMORY_V2_PROMPT_VERSION, mainRuleFor } from './prompt';
import { collectMemoryV2Selection } from './quickDelivery';
import {
	compareStable, conditionsMatch, conflictLosers, factKey, lexicalTerms, normalizeText, safeCardAlias, scoreRecord,
} from './quickSelect';
import type {
	MemoryV2QuickBinding, MemoryV2QuickCache, MemoryV2QuickCard, MemoryV2QuickDiagnostics,
	MemoryV2QuickOptions, MemoryV2QuickPrepareInput, MemoryV2QuickRestoreInput, MemoryV2QuickResult, MemoryV2QuickSelection,
	MemoryV2QuickValidateInput, MemoryV2QuickValidateResult, MemoryV2QuickVectorStatus, MemoryV2SelectionItem,
} from './quickTypes';
import {
	OPTIONAL_RETRIEVAL_TIMEOUT_MS, awaitWithOptionalDeadline, cosineSimilarity, embedQueryWithTimeout, loadMemoryV2Vectors,
	memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey,
} from './quickVectors';
import { mapLimit, SOURCE_CONCURRENCY } from './sourceConcurrency';
import { fixedRead, getSourceRow, loadRecord, mapRelation, rowNumber, rowString, sourceIdsForVersion, versionDependencies } from './rows';
import { isEffectiveRecord } from './rules';
import { sha256 } from './scope';
import {
	createLiveSourceCheckCache, recordAndDependenciesLiveReady, type LiveSourceCheckCache,
} from './sourcesOps';
import type { MemoryV2Internal } from './internal';
import type { MemoryV2Context, MemoryV2EffectiveSettings, MemoryV2EntryKind, MemoryV2Record, MemoryV2Relation, MemoryV2ScopeType } from './types';

type Db = import('../knowledge/sqlite').SqliteDatabase;
const MAX_CANDIDATES = 20;
const VECTOR_MIN_COSINE = 0.55;
const dependencyEdges = fixedRead("SELECT id, from_version, to_id, to_version FROM relations WHERE kind = 'depends' AND from_id = ? ORDER BY id");

interface QuickContextInfo {
	db: Db;
	libraryId: string;
	workspaceKey: string | null;
	workspaceKind?: 'vault-root' | 'directory';
	dialog: boolean;
	entry: MemoryV2EntryKind;
	effective: MemoryV2EffectiveSettings;
	configVersion: number;
	pinConfigVersion: number;
	binding: MemoryV2QuickBinding;
	allowed: boolean;
	reason: string;
	residentScopes: MemoryV2ScopeType[];
	recallScopes: MemoryV2ScopeType[];
	queryHash: string;
}

interface QuerySignals {
	conditionText: string;
	searchText: string;
	queryHash: string;
	/** 当前有效目标签名：用于绑定查询向量，目标替换后立即失效。 */
	targetKey: string;
	presentFactHaystack: string;
	canceledPhrases: string[];
	canceledTerms: string[];
	dateFilter?: string;
	activeSubject?: string;
	/** 插话是否明确替换了目标：需要撤销旧目标选择并以新目标重新检索。 */
	targetReplaced?: boolean;
}

interface RecallRankResult {
	candidates: MemoryV2QuickCard[];
	vector: MemoryV2QuickVectorStatus;
	candidatesBeforeLimit: number;
	candidatesAfterLimit: number;
	expanded: number;
}

interface RecallCandidate {
	record: MemoryV2Record;
	alias: string;
	score: number;
	order: number;
}

interface RecallPlan {
	cards: MemoryV2QuickCard[];
	preview: MemoryV2BudgetPreview;
	overflow: MemoryV2BudgetOverflow[];
}

function hash(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function queryHashOf(instruction: string, steeringTexts: readonly string[]): string {
	return hash('scribe-memory-v2-query\0' + JSON.stringify([instruction.trim(), steeringTexts.map(text => text.trim())]));
}

function sourceFingerprintsFor(db: Db, recordId: string, version: number): string[] {
	const ids = sourceIdsForVersion(db, recordId, version);
	return ids.map((sourceId) => {
		const row = getSourceRow(db, sourceId);
		const fingerprint = rowString(row, 'fingerprint');
		return fingerprint || sha256('scribe-memory-v2-missing-source\0' + sourceId + '\0' + rowString(row, 'identity_key'));
	});
}

/** 卡片展示事件日期；生效时间起点不是事件日期，没有明确事件日期时保持为空。 */
function cardDate(record: MemoryV2Record): string | null {
	return record.eventDate ?? null;
}

function dateMatches(record: MemoryV2Record, dateFilter: string | undefined): boolean {
	return dateFilter === undefined || cardDate(record) === dateFilter;
}

interface FactDescriptor {
	key: string;
	when: string;
	scope: string;
	source: string;
}

function sourceGroupOf(ids: readonly string[]): string {
	return [...ids].sort().join('|');
}

function descriptorFromRecord(record: MemoryV2Record): FactDescriptor {
	return {
		key: factKey(record.summary),
		when: normalizeText(record.conditions),
		scope: `${record.scope.type}:${record.scope.key}`,
		source: sourceGroupOf(record.sourceIds),
	};
}

function descriptorFromCard(card: MemoryV2QuickCard): FactDescriptor {
	return {
		key: factKey(card.text),
		when: normalizeText(card.when),
		scope: card.scope,
		source: sourceGroupOf(card.sourceFingerprints),
	};
}

/** 去重保护符号、数值、条件、范围与来源：仅同源同条件同范围的句读等价才合并。 */
function sameFact(a: FactDescriptor, b: FactDescriptor): boolean {
	return a.key.length >= 2 && a.key === b.key && a.when === b.when && a.scope === b.scope
		&& Boolean(a.source) && a.source === b.source;
}

function cardForRecord(db: Db, record: MemoryV2Record, order: number): MemoryV2QuickCard {
	return {
		...recordBudgetCard(record),
		order, sourceFingerprints: sourceFingerprintsFor(db, record.id, record.version),
	};
}

function toBudgetCard(card: MemoryV2QuickCard): BudgetCard {
	return {
		recordId: card.recordId,
		id: card.id, version: card.version, scope: card.scope, text: card.text, when: card.when, at: card.at,
		refs: card.refs, title: card.title, pinnedGroup: card.pinnedGroup, rank: card.rank,
	};
}

function selectionItems(cards: readonly MemoryV2QuickCard[]): MemoryV2SelectionItem[] {
	return cards.map((card, index) => ({
		recordId: card.recordId, alias: card.id, version: card.version, scope: card.scope,
		sourceFingerprints: [...card.sourceFingerprints], order: index,
	}));
}

function cardFromItem(
	db: Db,
	item: MemoryV2SelectionItem | { recordId: string; alias: string; version: number; scope: MemoryV2ScopeType; sourceFingerprints: string[] },
	record: MemoryV2Record,
	order: number,
): MemoryV2QuickCard {
	const card = cardForRecord(db, record, order);
	return { ...card, id: item.alias || card.id };
}

function normalizeRecipient(value: MemoryV2Context['recipient']) {
	return normalizeRecipientBinding(value);
}

function bindingMatches(a: MemoryV2QuickBinding | undefined, b: MemoryV2QuickBinding | undefined): boolean {
	if (!a || !b) return false;
	if (a.ownerContext !== b.ownerContext || a.libraryId !== b.libraryId || a.workspaceKey !== b.workspaceKey
		|| (a.workspaceKind ?? '') !== (b.workspaceKind ?? '') || a.conversationId !== b.conversationId
		|| a.entry !== b.entry || a.taskId !== b.taskId || a.targetVersion !== b.targetVersion
		|| (a.grantId ?? '') !== (b.grantId ?? '')) return false;
	if ((a.recipient === undefined) !== (b.recipient === undefined)) return false;
	return recipientMatches(a.recipient, b.recipient);
}

function dataRevision(db: Db): string {
	const scalar = (sql: string): number => {
		try {
			const row = db.prepare(sql).get() as { v?: unknown } | undefined;
			const value = Number(row?.v ?? 0);
			return Number.isFinite(value) ? value : 0;
		} catch { return 0; }
	};
	return [
		scalar('SELECT COALESCE(MAX(id), 0) AS v FROM change_log'),
		scalar('SELECT COALESCE(MAX(updated_at), 0) AS v FROM records'),
		scalar("SELECT COUNT(*) AS v FROM records WHERE status != 'purged'"),
		scalar('SELECT COALESCE(MAX(verified_at), 0) AS v FROM sources'),
		scalar('SELECT COUNT(*) AS v FROM sources'),
		scalar('SELECT COALESCE(MAX(created_at), 0) AS v FROM relations'),
		scalar('SELECT COALESCE(MAX(rowid), 0) AS v FROM relations'),
		scalar('SELECT COUNT(*) AS v FROM relations'),
		scalar('SELECT COALESCE(MAX(config_version), 0) AS v FROM settings'),
	].join(':');
}

/** 记录未来有效期边界；跨过任一开始/结束时刻都必须让常驻缓存失效重建。 */
function validityRevision(db: Db, now: number): string {
	try {
		const row = db.prepare(`SELECT
			COALESCE(MIN(CASE WHEN v.valid_from IS NOT NULL AND v.valid_from > ? THEN v.valid_from END), 0) AS next_from,
			COALESCE(MIN(CASE WHEN v.valid_until IS NOT NULL AND v.valid_until > ? THEN v.valid_until END), 0) AS next_until
			FROM record_versions v JOIN records r ON r.id = v.record_id AND v.version = r.current_version
			WHERE r.status = 'active'`).get(now, now) as { next_from?: unknown; next_until?: unknown } | undefined;
		return `${Number(row?.next_from ?? 0)}:${Number(row?.next_until ?? 0)}`;
	} catch {
		return `now:${now}`;
	}
}

function emptyBlock(enabled: boolean, budgetTokens: number) {
	return { enabled, budgetTokens, tokens: 0, items: [] as MemoryV2SelectionItem[], overflow: [] as MemoryV2BudgetOverflow[] };
}

function emptySelection(info: QuickContextInfo): MemoryV2QuickSelection {
	const residentEnabled = info.allowed && info.effective.residentEnabled;
	const recallEnabled = info.allowed && info.effective.recallEnabled;
	return {
		format: 1, templateVersion: MEMORY_V2_PROMPT_VERSION, budgetVersion: MEMORY_V2_BUDGET_VERSION,
		queryHash: info.queryHash, binding: info.binding, configVersion: info.configVersion, pinConfigVersion: info.pinConfigVersion,
		recallLimit: info.effective.recallLimit,
		resident: emptyBlock(residentEnabled, info.effective.residentBudgetTokens),
		recall: emptyBlock(recallEnabled, info.effective.recallBudgetTokens),
		residentCount: 0, recallCount: 0,
	};
}

function selectionFromPlans(
	info: QuickContextInfo,
	resident: { cards: MemoryV2QuickCard[]; preview: MemoryV2BudgetPreview },
	recall: { cards: MemoryV2QuickCard[]; preview: MemoryV2BudgetPreview },
): MemoryV2QuickSelection {
	const residentItems = selectionItems(resident.cards);
	const recallItems = selectionItems(recall.cards);
	return {
		format: 1, templateVersion: MEMORY_V2_PROMPT_VERSION, budgetVersion: MEMORY_V2_BUDGET_VERSION,
		queryHash: info.queryHash, binding: info.binding, configVersion: info.configVersion, pinConfigVersion: info.pinConfigVersion,
		recallLimit: info.effective.recallLimit,
		resident: {
			enabled: info.allowed && info.effective.residentEnabled, budgetTokens: info.effective.residentBudgetTokens,
			tokens: resident.preview.usedTokens, items: residentItems,
			overflow: resident.preview.overflow,
		},
		recall: {
			enabled: info.allowed && info.effective.recallEnabled, budgetTokens: info.effective.recallBudgetTokens,
			tokens: recall.preview.usedTokens, items: recallItems,
			overflow: recall.preview.overflow,
		},
		residentCount: residentItems.length, recallCount: recallItems.length,
	};
}

function resultOf(
	info: QuickContextInfo | undefined,
	selection: MemoryV2QuickSelection | null,
	residentCards: MemoryV2QuickCard[],
	recallCards: MemoryV2QuickCard[],
	diagnostics: MemoryV2QuickDiagnostics,
	extra: { allowed?: boolean; reason?: string; effective?: MemoryV2EffectiveSettings | null; binding?: MemoryV2QuickBinding | null; configVersion?: number } = {},
): MemoryV2QuickResult {
	const allowed = extra.allowed ?? Boolean(info?.allowed);
	const mainRuleText = mainRuleFor(info?.entry, allowed);
	const payloads = [
		residentCards.length ? residentSectionText(residentCards.map(toBudgetCard)) : '',
		recallCards.length ? recallSectionText(recallCards.map(toBudgetCard)) : '',
	].filter(Boolean);
	return {
		allowed: allowed && mainRuleText !== undefined,
		mainRule: allowed && mainRuleText !== undefined,
		...(extra.reason ?? info?.reason ? { reason: extra.reason ?? info?.reason } : {}),
		selection,
		residentCards,
		recallCards,
		cardsPayload: payloads.join('\n'),
		effective: extra.effective !== undefined ? extra.effective : (info?.effective ?? null),
		binding: extra.binding !== undefined ? extra.binding : (info?.binding ?? null),
		configVersion: extra.configVersion ?? info?.configVersion ?? 0,
		diagnostics,
	};
}

function emptyDiagnostics(mode: MemoryV2DiagnosticsMode = 'empty'): MemoryV2QuickDiagnostics {
	return {
		vector: 'disabled', candidatesBeforeLimit: 0, candidatesAfterLimit: 0, expanded: 0,
		selectedResident: 0, selectedRecall: 0, residentReused: false, mode, elapsedMs: 0,
	};
}

type MemoryV2DiagnosticsMode = MemoryV2QuickDiagnostics['mode'];

const dateConstraintPattern = /(?:(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日|(\d{4})[-/.](\d{1,2})[-/.](\d{1,2}))/gu;

function parseDateConstraint(text: string, latest = false): string | undefined {
	let found: string | undefined;
	for (const match of text.matchAll(dateConstraintPattern)) {
		const year = Number(match[1] ?? match[4]);
		const month = Number(match[2] ?? match[5]);
		const day = Number(match[3] ?? match[6]);
		const date = new Date(Date.UTC(year, month - 1, day));
		if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) continue;
		found = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
		if (!latest) return found;
	}
	return found;
}

function latestDateConstraint(texts: readonly string[]): string | undefined {
	for (let index = texts.length - 1; index >= 0; index--) {
		const found = parseDateConstraint(texts[index]!, true);
		if (found) return found;
	}
	return undefined;
}

interface SteeringRevision {
	phrases: string[];
	terms: string[];
	replaced: boolean;
	replacementSerial: number;
	latestTarget: string;
	followupTexts: string[];
}

function splitSteeringClauses(text: string): string[] {
	// 保留同一句中紧邻的“取消A，改为B”“不是A，而是B”，其余按标点切分为有序子句。
	return text
		.split(/(?:[。；;\n]+|[，,](?!\s*(?:而是|是|改为|改成|换成|改用|改查|改问|改看|转到|转为|切换到|替换为)))/u)
		.map(part => part.trim())
		.filter(Boolean);
}

function parseSteeringRevision(steeringTexts: readonly string[]): SteeringRevision {
	const cancelPattern = /(?:取消|放弃|不要|不再|停止|别查|别用|别看)([^，,。；;\n]{1,60}?)(?=[，,。；;\s]*(?:改为|改成|换成|改用|改查|改问|改看|转到|转为|切换到|替换为|转而|而是)|[，,。；;\n]|$)/gu;
	const replaceOldPattern = /(?:把|将|从)([^，,。；;\n]{1,40}?)(?:改为|改成|换成|改用|改查|改问|改看|替换为)/gu;
	const contrastPattern = /(?:不是|并非)([^，,。；;\n]{1,40}?)[，,。；;\s]*(?:而是|是)\s*([^，,。；;\n]{1,60})/gu;
	const replaceNewPattern = /(?:改为|改成|换成|改用|改查|改问|改看|转到|转为|切换到|替换为)(?:\s*[:：]\s*|\s*)([^，,。；;\n]{1,60})/gu;
	const ignoredTargetWords = /^(?:目标|对象|主题|重点|问题|任务|内容)$/u;

	let replaced = false;
	let replacementSerial = -1;
	let latestTarget = '';
	let followupTexts: string[] = [];
	let canceled = new Set<string>();

	const applyReplacement = (newTarget: string, immediateOldPhrases: readonly string[]) => {
		replaced = true;
		replacementSerial += 1;
		latestTarget = newTarget;
		// 每次目标替换都清除之前旧目标遗留的日期来源、补充和失效取消词。
		followupTexts = [];
		canceled = new Set<string>();
		const normNew = normalizeText(newTarget);
		for (const phrase of immediateOldPhrases) {
			const trimmed = phrase.trim();
			if (!trimmed || ignoredTargetWords.test(trimmed)) continue;
			if (normNew && normNew.includes(normalizeText(trimmed))) continue;
			canceled.add(trimmed);
		}
	};

	for (const rawText of steeringTexts) {
		const clauses = splitSteeringClauses(rawText);
		for (const clause of clauses) {
			interface ClauseEvent {
				index: number;
				kind: 'replace';
				newTarget: string;
				oldPhrases: string[];
			}
			const events: ClauseEvent[] = [];
			for (const match of clause.matchAll(contrastPattern)) {
				const oldPhrase = (match[1] ?? '').trim();
				const newPhrase = (match[2] ?? '').trim();
				if (newPhrase && !ignoredTargetWords.test(newPhrase)) {
					events.push({ index: match.index ?? 0, kind: 'replace', newTarget: newPhrase, oldPhrases: oldPhrase ? [oldPhrase] : [] });
				}
			}
			for (const match of clause.matchAll(replaceNewPattern)) {
				const newPhrase = (match[1] ?? '').trim();
				if (!newPhrase || ignoredTargetWords.test(newPhrase)) continue;
				const matchIndex = match.index ?? 0;
				const prefix = clause.slice(0, matchIndex);
				const oldPhrases: string[] = [];
				for (const item of prefix.matchAll(cancelPattern)) {
					const phrase = (item[1] ?? '').trim();
					if (phrase) oldPhrases.push(phrase);
				}
				for (const item of prefix.matchAll(replaceOldPattern)) {
					const phrase = (item[1] ?? '').trim();
					if (phrase) oldPhrases.push(phrase);
				}
				// 避免与同一位置的“不是A而是B”重复处理。
				if (!events.some(event => Math.abs(event.index - matchIndex) < 2 && event.newTarget === newPhrase)) {
					events.push({ index: matchIndex, kind: 'replace', newTarget: newPhrase, oldPhrases });
				}
			}
			if (events.length) {
				events.sort((a, b) => a.index - b.index);
				for (const event of events) applyReplacement(event.newTarget, event.oldPhrases);
				continue;
			}
			// 非替换子句：收集当前目标之后的取消词与适用补充。
			let cleaned = clause;
			for (const match of clause.matchAll(cancelPattern)) {
				const phrase = (match[1] ?? '').trim();
				if (phrase && !ignoredTargetWords.test(phrase)) {
					canceled.add(phrase);
					cleaned = cleaned.split(match[0]).join(' ');
				}
			}
			const remaining = cleaned.trim();
			if (remaining) followupTexts.push(remaining);
		}
	}

	const activeTargetTerms = new Set<string>(
		replaced ? lexicalTerms([latestTarget, ...followupTexts].join(' ')) : [],
	);
	const normActiveTarget = replaced ? normalizeText([latestTarget, ...followupTexts].join(' ')) : '';
	const phrases: string[] = [];
	const terms = new Set<string>();
	for (const phrase of canceled) {
		const normPhrase = normalizeText(phrase);
		if (!normPhrase) continue;
		if (replaced && normActiveTarget.includes(normPhrase)) continue;
		phrases.push(phrase);
		for (const term of lexicalTerms(phrase)) {
			// 保护最新有效目标的公共词（如把 2 月 1 日会议改为 2 月 2 日会议时不得误杀“会议”）。
			if (replaced && activeTargetTerms.has(term)) continue;
			terms.add(term);
		}
	}
	return { phrases, terms: [...terms], replaced, replacementSerial, latestTarget, followupTexts };
}

/** 只有出现明确指代或延续要求时才把近期对话带入检索，避免无关请求沿用上一轮主题。 */
function needsRecentContext(instruction: string, steeringTexts: readonly string[]): boolean {
	const text = [instruction, ...steeringTexts].join('\n');
	if (/(?:它|它们|他|她|他们|她们|这个|那个|这些|那些|上述|前面|刚才|之前|继续|接着|同样|还有|这项|那项|这件事|下一步|接下来|然后呢|为什么|怎么处理|如何处理|上面|同一个|其中|其余|其它)/u.test(text)) return true;
	return /\b(?:it|its|they|them|their|this|that|these|those|above|previous|earlier|former|latter|same|continue|continuing|next)\b/iu.test(text);
}

function buildSignals(input: {
	instruction?: string;
	steeringTexts?: string[];
	recentTexts?: string[];
	presentTexts?: string[];
	activeSubject?: string;
}): QuerySignals {
	const instruction = input.instruction ?? '';
	const steeringTexts = input.steeringTexts ?? [];
	const recentTexts = input.recentTexts ?? [];
	const revision = parseSteeringRevision(steeringTexts);
	const replacementMode = revision.replaced;
	const recentNeeded = !replacementMode && needsRecentContext(instruction, steeringTexts);
	// 目标替换后仅以最新有效目标及其后适用补充建立查询条件；彻底脱离旧指令与旧目标插话。
	const effectiveTexts = replacementMode
		? [revision.latestTarget, ...revision.followupTexts]
		: [instruction, ...steeringTexts];
	const stripCanceled = (text: string): string => {
		let result = text;
		for (const phrase of revision.phrases) if (phrase) result = result.split(phrase).join(' ');
		return result;
	};
	const search = stripCanceled([...effectiveTexts, ...(recentNeeded ? recentTexts : [])].join('\n'));
	const conditionText = normalizeText(stripCanceled(effectiveTexts.join('\n')));
	const presentFactHaystack = factKey([
		...(input.presentTexts ?? []), ...effectiveTexts, ...(recentNeeded ? recentTexts : []),
	].join('\n'));
	const rawActiveSubject = input.activeSubject?.trim() || undefined;
	const normalizedSearch = normalizeText(search);
	// 目标替换后不再沿用与新目标无关的旧活动对象，避免旧主题加分污染新目标。
	const activeSubject = replacementMode
		? (rawActiveSubject && (normalizedSearch.includes(normalizeText(rawActiveSubject)) || conditionText.includes(normalizeText(rawActiveSubject)))
			? rawActiveSubject : undefined)
		: rawActiveSubject;
	// 目标替换后时间条件仅跟随最新有效目标及其后适用补充；带日期转无日期时清除旧日期。
	const dateSourceTexts = effectiveTexts.map(stripCanceled);
	const dateFilter = latestDateConstraint(dateSourceTexts);
	const targetKey = replacementMode
		? `replace:${revision.replacementSerial}:${normalizeText(revision.latestTarget)}`
		: `base:${normalizeText(instruction)}`;
	return {
		conditionText,
		searchText: normalizedSearch,
		queryHash: queryHashOf(instruction, steeringTexts),
		targetKey,
		presentFactHaystack,
		canceledPhrases: revision.phrases,
		canceledTerms: revision.terms,
		...(dateFilter ? { dateFilter } : {}),
		...(activeSubject ? { activeSubject } : {}),
		...(replacementMode ? { targetReplaced: true } : {}),
	};
}

function canceledRecord(record: MemoryV2Record, signals: QuerySignals): boolean {
	if (!signals.canceledPhrases.length && !signals.canceledTerms.length) return false;
	const haystack = normalizeText([record.title, record.summary, record.body, record.conditions, record.subject ?? '', record.topic ?? ''].join('\n'));
	if (signals.canceledPhrases.some(phrase => normalizeText(phrase) && haystack.includes(normalizeText(phrase)))) return true;
	return signals.canceledTerms.some(term => haystack.includes(term));
}

function residentEligible(record: MemoryV2Record, info: QuickContextInfo): boolean {
	if (!info.residentScopes.includes(record.scope.type)) return false;
	if (!record.pinned) return false;
	if (record.kind === 'task' || record.kind === 'topic' || record.evidenceKind === 'derived') return false;
	if (record.kind === 'experience' && record.evidenceKind !== 'verified') return false;
	return true;
}

function recallEligible(record: MemoryV2Record, info: QuickContextInfo): boolean {
	if (!info.recallScopes.includes(record.scope.type)) return false;
	if (record.kind === 'topic' || record.evidenceKind === 'derived') return false;
	if (record.kind === 'experience' && record.evidenceKind !== 'verified') return false;
	// 用户直接表达并经宿主核验的偏好不是未核实推断：来源仍有效时允许自动召回；
	// 未核验推测、待确认与来源失效项继续排除，不能靠放开全部未核验记录解决召回。
	if (record.evidenceKind === 'unverified') {
		if (record.verification !== 'ok' || record.status !== 'active') return false;
		if (!directSourcesReady(info.db, record.id, record.version, record.evidenceKind)) return false;
	}
	if (!info.effective.residentEnabled && record.pinned) return false;
	return true;
}

function dedupeCardsByFact(cards: readonly MemoryV2QuickCard[]): MemoryV2QuickCard[] {
	const kept: FactDescriptor[] = [];
	const result: MemoryV2QuickCard[] = [];
	for (const card of cards) {
		const descriptor = descriptorFromCard(card);
		if (descriptor.key.length >= 2 && kept.some(other => sameFact(descriptor, other))) continue;
		if (descriptor.key.length >= 2) kept.push(descriptor);
		result.push(card);
	}
	return result;
}

function planResidentFromCards(cards: MemoryV2QuickCard[], info: QuickContextInfo): { cards: MemoryV2QuickCard[]; preview: MemoryV2BudgetPreview; overflow: MemoryV2BudgetOverflow[] } {
	const ordered = dedupeCardsByFact([...cards].sort(compareResidents));
	const prepared = ordered.map((card, index) => ({ ...card, order: index }));
	const preview = planResidentBlock(prepared.map(toBudgetCard), info.effective.residentBudgetTokens, info.allowed && info.effective.residentEnabled);
	const byId = new Map(prepared.map(card => [card.id, card] as const));
	const selected = preview.items.flatMap((item, index) => {
		const card = byId.get(item.id);
		return card ? [{ ...card, order: index }] : [];
	});
	return { cards: selected, preview, overflow: preview.overflow };
}

function planOrderedResident(cards: readonly MemoryV2QuickCard[], info: QuickContextInfo): { cards: MemoryV2QuickCard[]; preview: MemoryV2BudgetPreview; overflow: MemoryV2BudgetOverflow[] } {
	const prepared = dedupeCardsByFact([...cards].sort((a, b) => a.order - b.order || a.recordId.localeCompare(b.recordId)))
		.map((card, index) => ({ ...card, order: index }));
	const preview = planResidentBlock(prepared.map(toBudgetCard), info.effective.residentBudgetTokens, info.allowed && info.effective.residentEnabled);
	const byId = new Map(prepared.map(card => [card.id, card] as const));
	const selected = preview.items.flatMap((item, index) => {
		const card = byId.get(item.id);
		return card ? [{ ...card, order: index }] : [];
	});
	return { cards: selected, preview, overflow: preview.overflow };
}

function planRecallCards(cards: readonly MemoryV2QuickCard[], info: QuickContextInfo): RecallPlan {
	const ordered = [...cards].sort((a, b) => a.order - b.order || a.recordId.localeCompare(b.recordId) || a.id.localeCompare(b.id))
		.map((card, index) => ({ ...card, order: index }));
	const preview = planRecallBlock(ordered.map(toBudgetCard), info.effective.recallBudgetTokens, info.allowed && info.effective.recallEnabled, info.effective.recallLimit);
	const byId = new Map(ordered.map(card => [card.id, card] as const));
	const selected = preview.items.flatMap((item, index) => {
		const card = byId.get(item.id);
		return card ? [{ ...card, order: index }] : [];
	});
	return { cards: selected, preview, overflow: preview.overflow };
}

export interface QuickEngine {
	prepare(ctx: MemoryV2Context | undefined, input: MemoryV2QuickPrepareInput): Promise<MemoryV2QuickResult>;
	restore(ctx: MemoryV2Context | undefined, input: MemoryV2QuickRestoreInput): Promise<MemoryV2QuickResult>;
	validate(ctx: MemoryV2Context | undefined, input: MemoryV2QuickValidateInput): Promise<MemoryV2QuickValidateResult>;
}

export function createQuickEngine(rt: MemoryV2Internal, options: MemoryV2QuickOptions = {}): QuickEngine {
	const residentCache = new Map<string, { cards: MemoryV2QuickCard[] }>();
	const timeoutMs = options.optionalTimeoutMs ?? OPTIONAL_RETRIEVAL_TIMEOUT_MS;
	const vectorPath = options.vectorCachePath ?? memoryV2VectorCachePath(rt.options.vaultRoot);
	const embedder = options.embedder;
	const loadWorker = options.loadWorker;

	async function resolveInfo(
		ctx: MemoryV2Context | undefined,
		input: { instruction: string; steeringTexts?: string[]; grant?: MemoryV2QuickPrepareInput['grant'] },
	): Promise<QuickContextInfo | { unavailable: string }> {
		try { actorOf(rt, ctx); } catch { return { unavailable: 'identity-mismatch' }; }
		if (!ctx) return { unavailable: 'context-missing' };
		const db = await rt.db.readDb();
		if (!db) return { unavailable: 'db-unavailable' };
		let libraryId: string;
		try { libraryId = await libraryIdOf(rt); } catch { return { unavailable: 'library-unavailable' }; }
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		let workspaceKey: string | null = null;
		let workspaceKind: 'vault-root' | 'directory' | undefined;
		if (!dialog) {
			if (!ctx.workspace && !ctx.workspaceBinding) return { unavailable: 'workspace-unavailable' };
			try {
				const binding = await workspaceBindingFor(rt, ctx);
				if (!binding) return { unavailable: 'workspace-unavailable' };
				workspaceKey = binding.key;
				workspaceKind = binding.kind;
			} catch { return { unavailable: 'workspace-unavailable' }; }
		}
		const view = settingsViewFor(rt, db, dialog ? null : workspaceKey);
		const effective = view.effective;
		const pinConfigVersion = metaNumber(db, 'pin_config_version');
		const steeringTexts = input.steeringTexts ?? [];
		const roundDisabled = isRoundMemoryDisabled(input.instruction) || steeringTexts.some(text => isRoundMemoryDisabled(text));
		const evaluation = await evaluateGrant(rt, ctx, { grant: input.grant ?? null });
		const allowed = !roundDisabled && evaluation.purposes.read.allowed;
		const entry = ctx.entry ?? (dialog ? 'dialog' : 'agent');
		const recipient = normalizeRecipient(ctx.recipient);
		const binding: MemoryV2QuickBinding = {
			ownerContext: rt.ownerContext, libraryId, workspaceKey,
			...(workspaceKind ? { workspaceKind } : {}),
			conversationId: ctx.conversationId ?? '', entry, taskId: ctx.taskId ?? '',
			targetVersion: ctx.targetVersion ?? '',
			...(recipient ? { recipient } : {}),
			...(input.grant?.id ? { grantId: input.grant.id } : {}),
		};
		const residentScopes = allowed ? [...evaluation.scopes.resident] : [];
		const recallScopes = allowed ? [...evaluation.scopes.recall] : [];
		return {
			db, libraryId, workspaceKey, ...(workspaceKind ? { workspaceKind } : {}), dialog, entry, effective,
			configVersion: view.configVersion, pinConfigVersion, binding, allowed,
			reason: allowed ? '' : (roundDisabled ? 'round-disabled' : (evaluation.purposes.read.reason || 'read-denied')),
			residentScopes: allowed ? [...residentScopes] : [],
			recallScopes: allowed ? [...recallScopes] : [],
			queryHash: queryHashOf(input.instruction, steeringTexts),
		};
	}

	function recordScopeAllowed(db: Db, ctx: MemoryV2Context | undefined, record: MemoryV2Record, workspaceKey: string | null): boolean {
		try {
			return recordScopeAccess(db, ctx, record, workspaceKey, 'read').allowed;
		} catch {
			return false;
		}
	}

	async function freshRecordReady(
		info: QuickContextInfo, ctx: MemoryV2Context, expected: MemoryV2Record, now: number, cache: LiveSourceCheckCache,
	): Promise<boolean> {
		try {
			const latest = loadRecord(info.db, expected.id);
			if (!latest || latest.version !== expected.version
				|| latest.scope.type !== expected.scope.type || latest.scope.key !== expected.scope.key) return false;
			if (latest.status !== 'active' || latest.verification !== 'ok') return false;
			if (!isEffectiveRecord(latest, now)) return false;
			if (!directSourcesReady(info.db, latest.id, latest.version, latest.evidenceKind)) return false;
			if (!dependenciesReady(info.db, latest.id, now)) return false;
			if (!recordScopeAllowed(info.db, ctx, latest, info.workspaceKey)) return false;
			const scopes = [...info.residentScopes, ...info.recallScopes];
			return await recordAndDependenciesLiveReady(rt, info.db, latest, now, cache,
				item => recordScopeAllowed(info.db, ctx, item, info.workspaceKey) && scopes.includes(item.scope.type));
		} catch {
			return false;
		}
	}

	/** 最后一次异步核验之后，同步复核配置、条目、依赖、来源与有效期，避免回调期间的变更留下窗口。 */
	function finalConfigConsistent(info: QuickContextInfo): boolean {
		try {
			const view = settingsViewFor(rt, info.db, info.dialog ? null : info.workspaceKey);
			const current = view.effective;
			const expected = info.effective;
			return metaNumber(info.db, 'pin_config_version') === info.pinConfigVersion
				&& view.configVersion === info.configVersion
				&& current.masterEnabled === expected.masterEnabled
				&& current.residentEnabled === expected.residentEnabled
				&& current.residentBudgetTokens === expected.residentBudgetTokens
				&& current.recallEnabled === expected.recallEnabled
				&& current.recallBudgetTokens === expected.recallBudgetTokens
				&& current.recallLimit === expected.recallLimit
				&& current.localSemantic === expected.localSemantic;
		} catch {
			return false;
		}
	}

	function finalRecordSyncReady(
		info: QuickContextInfo,
		ctx: MemoryV2Context,
		record: MemoryV2Record,
		now: number,
		scopes: ReadonlySet<MemoryV2ScopeType>,
		path: ReadonlySet<string> = new Set(),
	): boolean {
		if (path.has(record.id)) return false;
		const next = new Set(path);
		next.add(record.id);
		if (record.status !== 'active' || record.verification !== 'ok') return false;
		if (!isEffectiveRecord(record, now)) return false;
		if (!scopes.has(record.scope.type)) return false;
		if (!recordScopeAllowed(info.db, ctx, record, info.workspaceKey)) return false;
		const sources = checkedDirectSources(info.db, record.id, record.version, record.evidenceKind);
		if (!sources) return false;
		if (!dependenciesReady(info.db, record.id, now)) return false;
		for (const row of sources) {
			// 非手工来源必须同时具备会话读取与当前授权回调，缺一不可。
			if (rowString(row, 'kind') !== 'manual' && (!rt.conversations || !rt.authorizeSource)) return false;
		}
		const deps = versionDependencies(info.db).all(record.id, record.version);
		for (const dep of deps) {
			const depId = rowString(dep, 'to_id');
			const depVersion = rowNumber(dep, 'to_version');
			const dependency = loadRecord(info.db, depId);
			if (!dependency || dependency.version !== depVersion) return false;
			if (!finalRecordSyncReady(info, ctx, dependency, now, scopes, next)) return false;
		}
		return true;
	}

	function finalCardLive(info: QuickContextInfo, ctx: MemoryV2Context, card: MemoryV2QuickCard, now: number): boolean {
		try {
			const scopes = new Set<MemoryV2ScopeType>([...info.residentScopes, ...info.recallScopes]);
			const latest = loadRecord(info.db, card.recordId);
			if (!latest || latest.version !== card.version || latest.scope.type !== card.scope) return false;
			if (!finalRecordSyncReady(info, ctx, latest, now, scopes)) return false;
			return JSON.stringify(sourceFingerprintsFor(info.db, card.recordId, card.version)) === JSON.stringify(card.sourceFingerprints);
		} catch {
			return false;
		}
	}

	function dependsEdgesSignature(db: Db, ids: readonly string[]): string {
		const queue = [...new Set(ids)];
		if (!queue.length) return '';
		const visited = new Set<string>();
		const edges: string[] = [];
		while (queue.length) {
			const current = queue.shift()!;
			if (visited.has(current)) continue;
			visited.add(current);
			const rows = dependencyEdges(db).all(current);
			for (const row of rows) {
				const relId = rowString(row, 'id');
				const toId = rowString(row, 'to_id');
				edges.push(`${relId}:${current}@${rowNumber(row, 'from_version')}->${toId}@${rowNumber(row, 'to_version')}`);
				if (toId && !visited.has(toId)) queue.push(toId);
			}
		}
		edges.sort();
		return edges.join('|');
	}

	/**
	 * 最后一次异步来源核验后的同步关系一致性检查：
	 * 覆盖异步回调期间新建或变更的 conflict 与 supersedes 关系，不触发新异步回调，彻底关闭窗口。
	 */
	function finalRelationDisqualifiedSync(
		info: QuickContextInfo,
		ctx: MemoryV2Context,
		cards: readonly MemoryV2QuickCard[],
		now: number,
		queryText: string,
		rejectedIds?: ReadonlySet<string>,
	): Set<string> {
		const ids = [...new Set(cards.map(card => card.recordId))];
		if (!ids.length) return new Set();
		const scopes = new Set<MemoryV2ScopeType>([...info.residentScopes, ...info.recallScopes]);
		const placeholders = ids.map(() => '?').join(',');
		let relations: MemoryV2Relation[];
		try {
			relations = (info.db.prepare(
				`SELECT * FROM relations WHERE kind IN ('conflict', 'supersedes') AND (from_id IN (${placeholders}) OR to_id IN (${placeholders})) ORDER BY id`,
			).all(...ids, ...ids)).map(mapRelation);
		} catch {
			return new Set(ids);
		}
		if (!relations.length) return new Set();
		const disqualified = new Set<string>();
		const recordMap = new Map<string, MemoryV2Record>();
		const loadEligible = (id: string): MemoryV2Record | undefined => {
			if (recordMap.has(id)) return recordMap.get(id);
			if (rejectedIds?.has(id)) return undefined;
			try {
				const record = loadRecord(info.db, id);
				if (!record) return undefined;
				if (!finalRecordSyncReady(info, ctx, record, now, scopes)) return undefined;
				recordMap.set(id, record);
				return record;
			} catch {
				return undefined;
			}
		};
		for (const id of ids) loadEligible(id);
		const conflicts: MemoryV2Relation[] = [];
		for (const relation of relations) {
			if (relation.kind === 'supersedes') {
				const replacement = loadEligible(relation.fromId);
				const old = recordMap.get(relation.toId);
				if (replacement && old && replacement.version === relation.fromVersion && old.version === relation.toVersion) {
					disqualified.add(old.id);
				}
				continue;
			}
			if (relation.kind === 'conflict') {
				loadEligible(relation.fromId);
				loadEligible(relation.toId);
				conflicts.push(relation);
			}
		}
		for (const loser of conflictLosers(conflicts, recordMap, queryText)) disqualified.add(loser);
		return disqualified;
	}

	async function loadVisibleRecords(
		info: QuickContextInfo, ctx: MemoryV2Context, now: number, liveCache: LiveSourceCheckCache,
		rejectedIds?: Set<string>,
	): Promise<MemoryV2Record[]> {
		const rows = info.db.prepare("SELECT id FROM records WHERE status = 'active' AND verification = 'ok' ORDER BY id").all() as { id?: unknown }[];
		const scopes = new Set<MemoryV2ScopeType>([...info.residentScopes, ...info.recallScopes]);
		// 权限与数据库状态先行过滤；异步来源核验并发执行，避免多个无关来源串行阻塞主请求。
		const candidates: MemoryV2Record[] = [];
		for (const row of rows) {
			try {
				const id = rowString(row, 'id');
				if (!id) continue;
				const record = loadRecord(info.db, id);
				if (!record || !isEffectiveRecord(record, now)) continue;
				if (!record.sourceIds.length) continue;
				if (!scopes.has(record.scope.type)) continue;
				if (!directSourcesReady(info.db, record.id, record.version, record.evidenceKind)) continue;
				if (!dependenciesReady(info.db, record.id, now)) continue;
				if (!recordScopeAllowed(info.db, ctx, record, info.workspaceKey)) continue;
				candidates.push(record);
			} catch { /* 单条记录损坏只跳过自身 */ }
		}
		if (!candidates.length) return [];
		const allow = (item: MemoryV2Record) => recordScopeAllowed(info.db, ctx, item, info.workspaceKey)
			&& scopes.has(item.scope.type);
		const passed = await mapLimit(candidates, SOURCE_CONCURRENCY, async record => {
			try {
				// 非手工来源必须实时核验；缺少会话存储或授权回调时无法核验，拒绝该内容。
				return await recordAndDependenciesLiveReady(rt, info.db, record, now, liveCache, allow);
			} catch {
				return false;
			}
		});
		const visible: MemoryV2Record[] = [];
		candidates.forEach((record, index) => {
			if (passed[index] === true) visible.push(record);
			else rejectedIds?.add(record.id);
		});
		return visible;
	}

	async function conflictLosersForRecords(
		info: QuickContextInfo, ctx: MemoryV2Context, records: readonly MemoryV2Record[], now: number,
		queryText: string, liveCache: LiveSourceCheckCache, rejectedIds?: Set<string>,
	): Promise<Set<string>> {
		const map = new Map(records.map(record => [record.id, record] as const));
		const ids = [...map.keys()];
		if (!ids.length) return new Set();
		const placeholders = ids.map(() => '?').join(',');
		const relations = (info.db.prepare(`SELECT * FROM relations WHERE kind = 'conflict' AND (from_id IN (${placeholders}) OR to_id IN (${placeholders})) ORDER BY id`)
			.all(...ids, ...ids)).map(mapRelation);
		const scopes = new Set<MemoryV2ScopeType>([...info.residentScopes, ...info.recallScopes]);
		for (const relation of relations) {
			for (const id of [relation.fromId, relation.toId]) {
				if (map.has(id)) continue;
				try {
					const record = loadRecord(info.db, id);
					if (!record || !isEffectiveRecord(record, now) || !scopes.has(record.scope.type)) continue;
					if (!directSourcesReady(info.db, record.id, record.version, record.evidenceKind) || !dependenciesReady(info.db, record.id, now)) continue;
					if (!recordScopeAllowed(info.db, ctx, record, info.workspaceKey)) continue;
					const ready = await recordAndDependenciesLiveReady(rt, info.db, record, now, liveCache,
						(item) => recordScopeAllowed(info.db, ctx, item, info.workspaceKey) && [...info.residentScopes, ...info.recallScopes].includes(item.scope.type));
					if (!ready) { rejectedIds?.add(id); continue; }
					map.set(id, record);
				} catch { /* 单条冲突对象不可用不影响其他条目 */ }
			}
		}
		return conflictLosers(relations, map, queryText);
	}

	function activeSubjectFrom(visible: readonly MemoryV2Record[], signals: QuerySignals, explicit?: string): string | undefined {
		if (signals.activeSubject) return signals.activeSubject;
		if (explicit?.trim()) return explicit.trim();
		const context = normalizeText(signals.searchText + '\n' + signals.conditionText);
		let best: string | undefined;
		for (const record of visible) {
			const subject = record.subject?.trim();
			if (!subject || normalizeText(subject).length < 2) continue;
			if (!context.includes(normalizeText(subject))) continue;
			if (!best || subject.length > best.length) best = subject;
		}
		return best;
	}

	function selectResident(
		info: QuickContextInfo, ctx: MemoryV2Context, visible: MemoryV2Record[], now: number, signals: QuerySignals,
	): { cards: MemoryV2QuickCard[]; preview: MemoryV2BudgetPreview; overflow: MemoryV2BudgetOverflow[]; reused: boolean; completeCards: MemoryV2QuickCard[] } {
		const key = [
			rt.ownerContext, info.libraryId, info.workspaceKey ?? '-', info.entry, info.binding.conversationId,
			info.residentScopes.join(','), info.binding.recipient?.fingerprint ?? '-', info.binding.recipient?.model ?? '-',
			info.configVersion, info.pinConfigVersion, info.effective.residentEnabled ? '1' : '0', info.effective.residentBudgetTokens,
			signals.dateFilter ?? '-', dataRevision(info.db), validityRevision(info.db, now),
		].join('|');
		void ctx;
		const conflicts = (info.db.prepare("SELECT * FROM relations WHERE kind = 'conflict' ORDER BY id").all()).map(mapRelation);
		const visibleMap = new Map(visible.map(record => [record.id, record] as const));
		const losers = conflictLosers(conflicts, visibleMap, signals.conditionText);
		// 常驻与动态使用同一事件日期过滤：无事件日期或日期不符的条目在指定日期查询中安全省略。
		const eligiblePool = visible.filter(record => residentEligible(record, info) && dateMatches(record, signals.dateFilter));
		if (info.allowed) {
			const cached = residentCache.get(key);
			if (cached) {
				const visibleById = new Map(eligiblePool.map(record => [record.id, record] as const));
				const filtered = cached.cards.filter(card => {
					const record = visibleById.get(card.recordId);
					return Boolean(record && record.version === card.version && !losers.has(record.id)
						&& !canceledRecord(record, signals) && dateMatches(record, signals.dateFilter));
				});
				if (filtered.length === cached.cards.length) {
					const plan = planResidentFromCards(filtered, info);
					return { ...plan, reused: true, completeCards: filtered };
				}
			}
		}
		const poolCards: MemoryV2QuickCard[] = [];
		const completeCards: MemoryV2QuickCard[] = [];
		try {
			eligiblePool.forEach((record, index) => {
				try {
					const card = cardForRecord(info.db, record, index);
					completeCards.push(card);
					if (!losers.has(record.id) && !canceledRecord(record, signals)) poolCards.push(card);
				} catch { /* 单条记录损坏不影响其他记忆与正常聊天 */ }
			});
		} catch { /* 忽略异常条目 */ }
		const plan = planResidentFromCards(poolCards, info);
		if (info.allowed) {
			if (residentCache.size >= 256) residentCache.delete(residentCache.keys().next().value!);
			// 缓存完整候选（不含按查询条件裁决的冲突与取消结果），命中时按当前查询与有效期重新裁剪。
			residentCache.set(key, { cards: completeCards });
		}
		return { ...plan, reused: false, completeCards };
	}

	function startVectorTask(
		info: QuickContextInfo, usable: readonly MemoryV2Record[], queryText: string, targetKey: string,
		cache: MemoryV2QuickCache | undefined, signal: AbortSignal | undefined,
		deadlineAt: number, allowNewEmbed: boolean, allowCachedVector: boolean,
	): Promise<{ status: MemoryV2QuickVectorStatus; scores: Map<string, number> }> {
		const stopped = (): MemoryV2QuickVectorStatus | undefined => {
			if (signal?.aborted) return 'error';
			if (performance.now() >= deadlineAt) return 'timeout';
			return undefined;
		};
		const run = async (): Promise<{ status: MemoryV2QuickVectorStatus; scores: Map<string, number> }> => {
			const scores = new Map<string, number>();
			const initialStop = stopped();
			if (initialStop) return { status: initialStop, scores };
			if (!info.effective.localSemantic) return { status: 'disabled', scores };
			if (!usable.length || !queryText) return { status: 'skipped', scores };
			if (!allowCachedVector && !allowNewEmbed) return { status: 'skipped', scores };
			if (cache?.queryVectorAttempted && (!cache.queryVector || !allowCachedVector || cache.queryVectorTargetKey !== targetKey)) {
				return { status: 'skipped', scores };
			}
			const loadOutcome = await awaitWithOptionalDeadline(
				loadMemoryV2Vectors(vectorPath, embedder, { signal, deadlineAt, loadWorker }), deadlineAt, signal);
			if (loadOutcome.status === 'timeout') return { status: 'timeout', scores };
			if (loadOutcome.status === 'aborted') return { status: 'error', scores };
			if (loadOutcome.status === 'error') return { status: 'corrupt', scores };
			const postLoadStop = stopped();
			if (postLoadStop) return { status: postLoadStop, scores };
			const load = loadOutcome.value;
			if (load.status !== 'ok') {
				const status: MemoryV2QuickVectorStatus = load.status === 'identity-mismatch' || load.status === 'dimension-mismatch'
					|| load.status === 'corrupt' || load.status === 'timeout' || load.status === 'skipped'
					? load.status : (embedder ? 'no-store' : 'missing');
				return { status, scores };
			}
			const keys = new Map<string, string>();
			for (const record of usable) {
				const contentHash = memoryV2VectorContentHash(record);
				const key = memoryV2VectorKey({
					libraryId: info.libraryId, scopeType: record.scope.type, scopeKey: record.scope.key,
					recordId: record.id, version: record.version, contentHash,
					identity: load.identity, dimensions: load.dimensions,
				});
				if (load.vectors.has(key)) keys.set(record.id, key);
			}
			if (!keys.size) return { status: 'no-store', scores };
			if (!embedder) return { status: 'missing', scores };
			const cacheSpace = `${load.identity}:${load.dimensions}`;
			let queryVector: Float32Array | undefined;
			let status: MemoryV2QuickVectorStatus = 'skipped';
			if (allowCachedVector && cache?.queryVector && cache.queryVectorSpace === cacheSpace
				&& cache.queryVectorTargetKey === targetKey) {
				queryVector = cache.queryVector;
				status = 'used';
			} else if (!allowNewEmbed || cache?.queryVectorAttempted) {
				if (cache) cache.queryVectorAttempted = true;
				status = 'skipped';
			} else {
				const beforeEmbedStop = stopped();
				if (beforeEmbedStop) return { status: beforeEmbedStop, scores };
				// 仅在真正启动查询向量计算时记为已尝试；可用性检测期间取消或跳过不污染任务缓存。
				const embedded = await embedQueryWithTimeout(embedder, queryText, signal, timeoutMs, load.dimensions, deadlineAt, () => {
					if (cache) cache.queryVectorAttempted = true;
				}, loadWorker);
				if (embedded.status === 'used' && embedded.vector) {
					const acceptStop = stopped();
					if (acceptStop) return { status: acceptStop, scores: new Map() };
					queryVector = embedded.vector;
					// 只在时间与取消状态均通过后写入缓存，并绑定当前有效目标签名。
					if (cache) {
						cache.queryVector = embedded.vector;
						cache.queryVectorSpace = cacheSpace;
						cache.queryVectorTargetKey = targetKey;
					}
					status = 'used';
				} else {
					status = embedded.status;
				}
			}
			if (queryVector) {
				let sinceYield = 0;
				for (const [recordId, key] of keys) {
					// 计分同样受共同截止时间与取消约束，超时后不接纳部分或全部迟到结果。
					const scoreStop = stopped();
					if (scoreStop) return { status: scoreStop, scores: new Map() };
					const record = usable.find(item => item.id === recordId);
					if (record) {
						const vector = load.vectors.get(key);
						if (vector) {
							const cosine = cosineSimilarity(queryVector, vector);
							if (cosine >= VECTOR_MIN_COSINE) scores.set(recordId, 0.5 + cosine);
						}
					}
					sinceYield += 1;
					// 大批量计分定期让出事件循环，确保共享截止时间与任务取消能及时打断。
					if (sinceYield >= 32) {
						sinceYield = 0;
						await nextImmediate();
						const yieldStop = stopped();
						if (yieldStop) return { status: yieldStop, scores: new Map() };
					}
				}
				const finalStop = stopped();
				if (finalStop) return { status: finalStop, scores: new Map() };
			}
			return { status, scores };
		};
		return run().catch(() => ({ status: 'error', scores: new Map<string, number>() }));
	}

	async function rankRecall(
		info: QuickContextInfo, ctx: MemoryV2Context, visible: MemoryV2Record[], now: number,
		residentIds: ReadonlySet<string>, signals: QuerySignals,
		options: {
			excludeRecordIds?: ReadonlySet<string>;
			cache?: MemoryV2QuickCache;
			allowNewEmbed: boolean;
			allowCachedVector: boolean;
			signal?: AbortSignal;
			deadlineAt: number;
		},
	): Promise<RecallRankResult> {
		const queryTerms = lexicalTerms(signals.searchText);
		const residentDescriptors: FactDescriptor[] = [];
		for (const record of visible) {
			if (!residentIds.has(record.id)) continue;
			const descriptor = descriptorFromRecord(record);
			if (descriptor.key.length >= 2) residentDescriptors.push(descriptor);
		}
		const presentHaystack = signals.presentFactHaystack;
		const conflicts = (info.db.prepare("SELECT * FROM relations WHERE kind = 'conflict' ORDER BY id").all()).map(mapRelation);
		const visibleMap = new Map(visible.map(record => [record.id, record] as const));
		const losers = conflictLosers(conflicts, visibleMap, signals.conditionText);
		const conditionPass = (record: MemoryV2Record) => {
			try { return conditionsMatch(record.conditions, signals.conditionText); } catch { return false; }
		};
		const datePass = (record: MemoryV2Record) => dateMatches(record, signals.dateFilter);
		const blockedByResident = (record: MemoryV2Record) => {
			const descriptor = descriptorFromRecord(record);
			return descriptor.key.length >= 2 && residentDescriptors.some(other => sameFact(descriptor, other));
		};
		const blockedByPresence = (record: MemoryV2Record) => {
			const key = factKey(record.summary);
			if (key.length < 2) return false;
			return Boolean(presentHaystack && presentHaystack.includes(key));
		};
		const pool = visible.filter(record => {
			try {
				return recallEligible(record, info) && !residentIds.has(record.id)
					&& !(options.excludeRecordIds?.has(record.id) ?? false) && !losers.has(record.id)
					&& !canceledRecord(record, signals) && conditionPass(record) && datePass(record);
			} catch { return false; }
		});
		const usable = pool.filter(record => {
			try { return !blockedByResident(record) && !blockedByPresence(record); } catch { return false; }
		});
		const activeSubject = activeSubjectFrom(visible, signals);
		const scores = new Map<string, number>();
		const vectorTask = startVectorTask(
			info, usable, signals.searchText, signals.targetKey,
			options.cache, options.signal, options.deadlineAt, options.allowNewEmbed, options.allowCachedVector,
		);
		for (const record of usable) {
			const score = scoreRecord(record, { query: signals.searchText, queryTerms, ...(activeSubject ? { subjectActive: activeSubject } : {}) });
			if (score > 0) scores.set(record.id, score);
		}
		let vectorStatus: MemoryV2QuickVectorStatus = 'skipped';
		const vector = await vectorTask;
		vectorStatus = vector.status;
		for (const [id, score] of vector.scores) scores.set(id, Math.max(scores.get(id) ?? 0, score));
		const recordById = new Map(usable.map(record => [record.id, record] as const));
		const candidates: RecallCandidate[] = [...scores.entries()].map(([id, score]) => {
			const record = recordById.get(id)!;
			return { record, alias: safeCardAlias(id), score, order: 0 };
		}).filter(item => item.record);
		const before = candidates.length;
		candidates.sort(compareStable);
		const top = candidates.slice(0, MAX_CANDIDATES);
		const allRelations = (info.db.prepare('SELECT * FROM relations ORDER BY id').all()).map(mapRelation);
		const adjacency = new Map<string, MemoryV2Relation[]>();
		for (const relation of allRelations) {
			if (relation.kind === 'conflict') continue;
			for (const [id, version] of [[relation.fromId, relation.fromVersion], [relation.toId, relation.toVersion]] as const) {
				const record = visibleMap.get(id);
				if (!record || record.version !== version) continue;
				const list = adjacency.get(id) ?? [];
				list.push(relation);
				adjacency.set(id, list);
			}
		}
		const byId = new Map(top.map(item => [item.record.id, item] as const));
		let expanded = 0;
		for (const hit of [...top]) {
			for (const relation of adjacency.get(hit.record.id) ?? []) {
				if (relation.kind === 'conflict') continue;
				if (relation.fromId === hit.record.id && relation.fromVersion !== hit.record.version) continue;
				if (relation.toId === hit.record.id && relation.toVersion !== hit.record.version) continue;
				const otherId = relation.fromId === hit.record.id ? relation.toId : relation.fromId;
				const otherVersion = relation.fromId === hit.record.id ? relation.toVersion : relation.fromVersion;
				const other = visibleMap.get(otherId);
				if (!other || other.version !== otherVersion || !recallEligible(other, info) || losers.has(other.id)) continue;
				if (residentIds.has(other.id) || options.excludeRecordIds?.has(other.id)) continue;
				if (canceledRecord(other, signals) || !conditionPass(other) || !datePass(other)
					|| blockedByResident(other) || blockedByPresence(other)) continue;
				if (!recordScopeAllowed(info.db, ctx, other, info.workspaceKey)) continue;
				const score = Math.max(byId.get(other.id)?.score ?? 0, hit.score * 0.5 + 0.1);
				if (!byId.has(other.id)) expanded += 1;
				const candidate: RecallCandidate = { record: other, alias: safeCardAlias(other.id), score, order: 0 };
				byId.set(other.id, candidate);
			}
		}
		const merged = [...byId.values()].sort(compareStable);
		const trimmed = merged.slice(0, MAX_CANDIDATES);
		// 仅同源、同条件、同范围且句读等价的摘要去重；符号、数值、条件、范围或来源不同均保留。
		const keptDescriptors: FactDescriptor[] = [];
		const deduped: RecallCandidate[] = [];
		for (const candidate of trimmed) {
			const descriptor = descriptorFromRecord(candidate.record);
			if (descriptor.key.length >= 2 && keptDescriptors.some(other => sameFact(descriptor, other))) continue;
			if (descriptor.key.length >= 2) keptDescriptors.push(descriptor);
			deduped.push(candidate);
		}
		const cards = deduped.map((candidate, index) => ({ ...cardForRecord(info.db, candidate.record, index), order: index }));
		return {
			candidates: cards, vector: vectorStatus, candidatesBeforeLimit: before,
			candidatesAfterLimit: trimmed.length, expanded,
		};
	}

	async function validateItems(
		info: QuickContextInfo, ctx: MemoryV2Context, selection: MemoryV2QuickSelection, now: number,
		options: { allowRefresh: boolean; queryText: string; dateFilter?: string; cache: LiveSourceCheckCache; canceled?: QuerySignals },
	): Promise<{
		resident: MemoryV2QuickCard[]; recall: MemoryV2QuickCard[];
		invalidResident: number; invalidRecall: number; refreshed: boolean;
		rejectedIds: Set<string>;
	}> {
		const validateBlock = async (items: readonly MemoryV2SelectionItem[], block: 'resident' | 'recall'): Promise<{ cards: MemoryV2QuickCard[]; invalid: number; refreshed: boolean; records: MemoryV2Record[] }> => {
			const cards: MemoryV2QuickCard[] = [];
			const records: MemoryV2Record[] = [];
			let invalid = 0;
			let refreshed = false;
			for (const item of items) {
				try {
					const record = loadRecord(info.db, item.recordId);
					if (!record) { invalid += 1; continue; }
					const allowedScope = block === 'resident' ? info.residentScopes : info.recallScopes;
					if (!allowedScope.includes(record.scope.type) || record.scope.type !== item.scope) { invalid += 1; continue; }
					const eligible = block === 'resident' ? residentEligible(record, info) : recallEligible(record, info);
					if (!eligible || !isEffectiveRecord(record, now)
						|| !directSourcesReady(info.db, record.id, record.version, record.evidenceKind)
						|| !dependenciesReady(info.db, record.id, now)
						|| !recordScopeAllowed(info.db, ctx, record, info.workspaceKey)) { invalid += 1; continue; }
					if (block === 'recall' && !conditionsMatch(record.conditions, options.queryText)) { invalid += 1; continue; }
					if (!dateMatches(record, options.dateFilter)) { invalid += 1; continue; }
					if (block === 'recall' && options.canceled && canceledRecord(record, options.canceled)) { invalid += 1; continue; }
					let liveReady = false;
					try {
						liveReady = await recordAndDependenciesLiveReady(rt, info.db, record, now, options.cache,
							item => recordScopeAllowed(info.db, ctx, item, info.workspaceKey) && [...info.residentScopes, ...info.recallScopes].includes(item.scope.type));
					} catch { liveReady = false; }
					if (!liveReady) { invalid += 1; continue; }
					const fingerprints = sourceFingerprintsFor(info.db, record.id, record.version);
					if (record.version === item.version && record.scope.type === item.scope
						&& safeCardAlias(record.id) === item.alias
						&& JSON.stringify(fingerprints) === JSON.stringify(item.sourceFingerprints)) {
						cards.push(cardFromItem(info.db, item, record, item.order));
						records.push(record);
						continue;
					}
					if (options.allowRefresh && record.version > item.version) {
						refreshed = true;
						cards.push(cardFromItem(info.db, { ...item, version: record.version, sourceFingerprints: fingerprints }, record, item.order));
						records.push(record);
						continue;
					}
					invalid += 1;
				} catch {
					invalid += 1;
				}
			}
			return { cards, invalid, refreshed, records };
		};
		const resident = await validateBlock(selection.resident.items, 'resident');
		const recall = await validateBlock(selection.recall.items, 'recall');
		const allRecords = new Map<string, MemoryV2Record>();
		for (const record of resident.records) allRecords.set(record.id, record);
		for (const record of recall.records) allRecords.set(record.id, record);
		const rejectedIds = new Set<string>();
		const losers = await conflictLosersForRecords(info, ctx, [...allRecords.values()], now, options.queryText, options.cache, rejectedIds);
		// 异步来源核验完成后，用新的核验缓存再次确认版本、依赖与来源授权一致，再放行选择。
		const freshCache = createLiveSourceCheckCache();
		const unique = [...allRecords.values()];
		const dependsBefore = new Map(unique.map(record => [record.id, dependsEdgesSignature(info.db, [record.id])] as const));
		const freshResults = await mapLimit(unique, 4, record => freshRecordReady(info, ctx, record, now, freshCache));
		const freshOk = new Map(unique.map((record, index) => [
			record.id,
			freshResults[index] === true && dependsEdgesSignature(info.db, [record.id]) === dependsBefore.get(record.id),
		] as const));
		const residentCards = resident.cards.filter(card => !losers.has(card.recordId) && freshOk.get(card.recordId) === true);
		const recallCards = recall.cards.filter(card => !losers.has(card.recordId) && freshOk.get(card.recordId) === true);
		const droppedResident = resident.cards.length - residentCards.length;
		const droppedRecall = recall.cards.length - recallCards.length;
		return {
			resident: residentCards,
			recall: recallCards,
			invalidResident: resident.invalid + droppedResident,
			invalidRecall: recall.invalid + droppedRecall,
			refreshed: resident.refreshed || recall.refreshed,
			rejectedIds,
		};
	}

	function filterRecallPresence(cards: readonly MemoryV2QuickCard[], signals: QuerySignals, residentCards: readonly MemoryV2QuickCard[] = []): MemoryV2QuickCard[] {
		const residentDescriptors = residentCards.map(descriptorFromCard).filter(item => item.key.length >= 2);
		const keptDescriptors: FactDescriptor[] = [];
		const result: MemoryV2QuickCard[] = [];
		for (const card of cards) {
			const descriptor = descriptorFromCard(card);
			if (descriptor.key.length >= 2) {
				if (residentDescriptors.some(other => sameFact(descriptor, other))) continue;
				if (signals.presentFactHaystack && signals.presentFactHaystack.includes(descriptor.key)) continue;
				if (keptDescriptors.some(other => sameFact(descriptor, other))) continue;
				keptDescriptors.push(descriptor);
			}
			result.push(card);
		}
		return result;
	}

	function mergeRecallCards(kept: readonly MemoryV2QuickCard[], extra: readonly MemoryV2QuickCard[]): MemoryV2QuickCard[] {
		const seenIds = new Set<string>();
		const keptDescriptors: FactDescriptor[] = [];
		const result: MemoryV2QuickCard[] = [];
		for (const card of [...kept, ...extra]) {
			if (seenIds.has(card.recordId)) continue;
			const descriptor = descriptorFromCard(card);
			if (descriptor.key.length >= 2 && keptDescriptors.some(other => sameFact(descriptor, other))) continue;
			if (descriptor.key.length >= 2) keptDescriptors.push(descriptor);
			seenIds.add(card.recordId);
			result.push({ ...card, order: result.length });
		}
		return result;
	}

	async function prepare(ctx: MemoryV2Context | undefined, input: MemoryV2QuickPrepareInput): Promise<MemoryV2QuickResult> {
		const started = performance.now();
		const deadlineAt = started + timeoutMs;
		const grantInput = { instruction: input.instruction, steeringTexts: input.steeringTexts, grant: input.grant };
		const emptyResult = (target: QuickContextInfo | { unavailable: string }, mode: MemoryV2DiagnosticsMode = 'empty'): MemoryV2QuickResult => {
			const elapsedMs = performance.now() - started;
			if ('unavailable' in target) {
				return resultOf(undefined, null, [], [], { ...emptyDiagnostics(mode), elapsedMs }, { allowed: false, reason: target.unavailable, effective: null, binding: null, configVersion: 0 });
			}
			return resultOf(target, emptySelection(target), [], [], { ...emptyDiagnostics(mode), elapsedMs });
		};
		let info = await resolveInfo(ctx, input);
		if ('unavailable' in info) return emptyResult(info);
		if (!info.allowed) {
			// 明确拒绝/总开关关闭在读取记录和向量索引前直接返回，不触发全库扫描。
			return resultOf(info, emptySelection(info), [], [], { ...emptyDiagnostics('empty'), elapsedMs: performance.now() - started });
		}
		const now = rt.now();
		const signals = buildSignals(input);
		const liveCache = createLiveSourceCheckCache();
		const previous = input.previous ?? null;
		const previousHeaderOk = previous !== null && bindingMatches(previous.selection.binding, info.binding)
			&& previous.selection.templateVersion === MEMORY_V2_PROMPT_VERSION
			&& previous.selection.budgetVersion === MEMORY_V2_BUDGET_VERSION
			&& previous.selection.configVersion === info.configVersion
			&& previous.selection.pinConfigVersion === info.pinConfigVersion
			&& previous.selection.recallLimit === info.effective.recallLimit
			&& previous.selection.resident.budgetTokens === info.effective.residentBudgetTokens
			&& previous.selection.recall.budgetTokens === info.effective.recallBudgetTokens
			&& previous.selection.resident.enabled === info.effective.residentEnabled
			&& previous.selection.recall.enabled === info.effective.recallEnabled;
		const queryUnchanged = previous !== null && previous.selection.queryHash === info.queryHash
			&& !previous.targetChanged && !(previous.deltaTexts?.length);

		// 同轮有效复用：只按已选编号、版本、来源与当前授权逐项复核，避免全库记录扫描。
		if (previous && previousHeaderOk && queryUnchanged) {
			const validated = await validateItems(info, ctx!, previous.selection, now, {
				allowRefresh: true, queryText: signals.conditionText, dateFilter: signals.dateFilter, cache: liveCache, canceled: signals,
			});
			let residentPlan = planOrderedResident(validated.resident, info);
			const presentFiltered = filterRecallPresence(validated.recall, signals, residentPlan.cards);
			const presenceDropped = presentFiltered.length !== validated.recall.length;
			if (validated.invalidResident === 0 && validated.invalidRecall === 0 && !validated.refreshed && !presenceDropped) {
				const latest = await resolveInfo(ctx, grantInput);
				if ('unavailable' in latest || !latest.allowed) return emptyResult(latest, 'reuse');
				if (!bindingMatches(latest.binding, info.binding) || latest.configVersion !== info.configVersion
					|| latest.pinConfigVersion !== info.pinConfigVersion || latest.effective.recallLimit !== info.effective.recallLimit
					|| latest.effective.residentBudgetTokens !== info.effective.residentBudgetTokens
					|| latest.effective.recallBudgetTokens !== info.effective.recallBudgetTokens
					|| latest.effective.residentEnabled !== info.effective.residentEnabled
					|| latest.effective.recallEnabled !== info.effective.recallEnabled || !finalConfigConsistent(latest)) {
					return emptyResult(latest, 'reuse');
				}
				const finalNow = rt.now();
				const liveResidentCards = validated.resident.filter(card => finalCardLive(latest, ctx!, card, finalNow));
				const livePresentCards = presentFiltered.filter(card => finalCardLive(latest, ctx!, card, finalNow));
				const relationLosers = finalRelationDisqualifiedSync(
					latest, ctx!, [...liveResidentCards, ...livePresentCards], finalNow, signals.conditionText, validated.rejectedIds,
				);
				const finalResidentCards = liveResidentCards.filter(card => !relationLosers.has(card.recordId));
				const finalPresentCards = livePresentCards.filter(card => !relationLosers.has(card.recordId));
				if (finalResidentCards.length !== validated.resident.length || finalPresentCards.length !== presentFiltered.length) {
					// 回调期间失效或新冲突落败的条目单独剔除，仍有效条目按当前预算重建，不整份丢弃其他记忆。
					residentPlan = planOrderedResident(finalResidentCards, latest);
					const keptRecall = filterRecallPresence(finalPresentCards, signals, residentPlan.cards);
					const recallPlan = planRecallCards(keptRecall, latest);
					const selection = selectionFromPlans(latest, residentPlan, recallPlan);
					const diagnostics: MemoryV2QuickDiagnostics = {
						...emptyDiagnostics('reuse'), residentReused: true,
						selectedResident: residentPlan.cards.length, selectedRecall: recallPlan.cards.length,
						elapsedMs: performance.now() - started,
					};
					return resultOf(latest, selection, residentPlan.cards, recallPlan.cards, diagnostics);
				}
				let recallPlan = planRecallCards(presentFiltered, info);
				const mergeOverflow = (
					previousOverflow: readonly MemoryV2BudgetOverflow[],
					selectedCards: readonly MemoryV2QuickCard[],
					plan: RecallPlan | typeof residentPlan,
				) => {
					const selected = new Set(selectedCards.map(card => card.id));
					const merged = [...plan.preview.overflow];
					const seen = new Set(merged.map(item => item.id ?? item.title));
					for (const item of previousOverflow) {
						if (item.id && selected.has(item.id)) continue;
						const key = item.id ?? item.title;
						if (seen.has(key)) continue;
						seen.add(key);
						merged.push(item);
					}
					return merged;
				};
				const residentOverflow = mergeOverflow(previous.selection.resident.overflow, residentPlan.cards, residentPlan);
				const recallOverflow = mergeOverflow(previous.selection.recall.overflow, recallPlan.cards, recallPlan);
				residentPlan = { ...residentPlan, preview: { ...residentPlan.preview, overflow: residentOverflow }, overflow: residentOverflow };
				recallPlan = { ...recallPlan, preview: { ...recallPlan.preview, overflow: recallOverflow }, overflow: recallOverflow };
				const selection = selectionFromPlans(info, residentPlan, recallPlan);
				const diagnostics: MemoryV2QuickDiagnostics = {
					...emptyDiagnostics('reuse'), residentReused: true,
					selectedResident: residentPlan.cards.length, selectedRecall: recallPlan.cards.length,
					elapsedMs: performance.now() - started,
				};
				return resultOf(info, selection, residentPlan.cards, recallPlan.cards, diagnostics);
			}
		}

		const rejectedVisibleIds = new Set<string>();
		let visible = await loadVisibleRecords(info, ctx!, now, liveCache, rejectedVisibleIds);
		// 异步来源核验结束后再次确认开关、授权、作用域与配置一致；关闭即返回空内容而正常聊天继续。
		const afterLoad = await resolveInfo(ctx, grantInput);
		if ('unavailable' in afterLoad || !afterLoad.allowed) return emptyResult(afterLoad);
		const scopeOrConfigChanged = afterLoad.residentScopes.join(',') !== info.residentScopes.join(',')
			|| afterLoad.recallScopes.join(',') !== info.recallScopes.join(',')
			|| afterLoad.workspaceKey !== info.workspaceKey
			|| afterLoad.configVersion !== info.configVersion || afterLoad.pinConfigVersion !== info.pinConfigVersion
			|| afterLoad.effective.residentEnabled !== info.effective.residentEnabled
			|| afterLoad.effective.recallEnabled !== info.effective.recallEnabled
			|| afterLoad.effective.recallLimit !== info.effective.recallLimit
			|| afterLoad.effective.residentBudgetTokens !== info.effective.residentBudgetTokens
			|| afterLoad.effective.recallBudgetTokens !== info.effective.recallBudgetTokens;
		info = afterLoad;
		if (scopeOrConfigChanged) {
			rejectedVisibleIds.clear();
			visible = await loadVisibleRecords(info, ctx!, now, createLiveSourceCheckCache(), rejectedVisibleIds);
		}
		let residentSelection = selectResident(info, ctx!, visible, now, signals);
		const residentIds = new Set(residentSelection.cards.map(card => card.recordId));
		const recallDisabled = !info.effective.recallEnabled;
		let recallCards: MemoryV2QuickCard[] = [];
		let recallPlan: RecallPlan = {
			cards: [], overflow: [],
			preview: { blockEnabled: false, capTokens: info.effective.recallBudgetTokens, usedTokens: 0, items: [], overflow: [], estimate: 'estimate' },
		};
		let vectorStatus: MemoryV2QuickVectorStatus = 'disabled';
		let candidatesBeforeLimit = 0;
		let candidatesAfterLimit = 0;
		let expanded = 0;
		let mode: MemoryV2DiagnosticsMode = previous ? 'refresh' : 'fresh';
		const residentReused = residentSelection.reused;
		const targetChangedOverall = signals.targetReplaced === true
			|| previous?.targetChanged === true
			|| (previous !== null && (
				previous.selection.binding.targetVersion !== info.binding.targetVersion
				|| previous.selection.binding.taskId !== info.binding.taskId
				|| previous.selection.binding.entry !== info.binding.entry
			));
		// 目标替换时立即清除旧目标查询向量影响，且不为此额外调用向量模型。
		if (input.cache && (targetChangedOverall
			|| (input.cache.queryVectorTargetKey !== undefined && input.cache.queryVectorTargetKey !== signals.targetKey))) {
			input.cache.queryVector = undefined;
			input.cache.queryVectorSpace = undefined;
			input.cache.queryVectorTargetKey = undefined;
			if (targetChangedOverall) input.cache.queryVectorAttempted = true;
		}
		const allowCachedVector = !targetChangedOverall;

		if (previous && previousHeaderOk) {
			const targetChanged = targetChangedOverall;
			const validated = targetChanged ? undefined : await validateItems(info, ctx!, previous.selection, now, {
				allowRefresh: true, queryText: signals.conditionText, dateFilter: signals.dateFilter, cache: liveCache, canceled: signals,
			});
			if (validated) for (const id of validated.rejectedIds) rejectedVisibleIds.add(id);
			if (targetChanged) {
				mode = 'refresh';
				if (!recallDisabled) {
					const ranked = await rankRecall(info, ctx!, visible, now, residentIds, signals, {
						cache: input.cache, allowNewEmbed: false, allowCachedVector: false, signal: input.signal, deadlineAt,
					});
					vectorStatus = ranked.vector; candidatesBeforeLimit = ranked.candidatesBeforeLimit;
					candidatesAfterLimit = ranked.candidatesAfterLimit; expanded = ranked.expanded;
					recallPlan = planRecallCards(ranked.candidates, info);
					recallCards = recallPlan.cards;
				} else vectorStatus = 'disabled';
			} else {
				const validatedRecall = validated!.recall;
				const keptRaw = validatedRecall
					.filter(card => {
						try {
							const record = loadRecord(info.db, card.recordId);
							if (!record) return false;
							if (!conditionsMatch(record.conditions, signals.conditionText)) return false;
							if (!dateMatches(record, signals.dateFilter)) return false;
							return !canceledRecord(record, signals);
						} catch { return false; }
					})
					.sort((a, b) => a.order - b.order)
					.map((card, index) => ({ ...card, order: index }));
				const kept = filterRecallPresence(keptRaw, signals, residentSelection.cards);
				const keptIds = new Set(kept.map(card => card.recordId));
				mode = 'refresh';
				if (!recallDisabled) {
					const extra = await rankRecall(info, ctx!, visible, now, residentIds, signals, {
						excludeRecordIds: keptIds, cache: input.cache, allowNewEmbed: false, allowCachedVector, signal: input.signal, deadlineAt,
					});
					vectorStatus = extra.vector; candidatesBeforeLimit = extra.candidatesBeforeLimit;
					candidatesAfterLimit = extra.candidatesAfterLimit; expanded = extra.expanded;
					const merged = mergeRecallCards(kept, extra.candidates);
					recallPlan = planRecallCards(merged, info);
					recallCards = recallPlan.cards;
				} else {
					const plan = planRecallCards([], info);
					recallPlan = { ...plan, preview: { ...plan.preview, blockEnabled: false } };
					recallCards = [];
					vectorStatus = 'disabled';
				}
			}
		} else {
			mode = 'fresh';
			if (!recallDisabled) {
				const ranked = await rankRecall(info, ctx!, visible, now, residentIds, signals, {
					cache: input.cache, allowNewEmbed: !previous && !targetChangedOverall, allowCachedVector, signal: input.signal, deadlineAt,
				});
				vectorStatus = ranked.vector; candidatesBeforeLimit = ranked.candidatesBeforeLimit;
				candidatesAfterLimit = ranked.candidatesAfterLimit; expanded = ranked.expanded;
				recallPlan = planRecallCards(ranked.candidates, info);
				recallCards = recallPlan.cards;
			} else vectorStatus = 'disabled';
		}

		// 异步检索与向量等待结束后再次确认所选记录版本、依赖与来源授权；失效条目移除后按原预算重排。
		const allSelectedIds = new Set([...residentSelection.cards, ...recallCards].map(card => card.recordId));
		if (allSelectedIds.size) {
			const visibleById = new Map(visible.map(record => [record.id, record] as const));
			const expectedRecords: MemoryV2Record[] = [];
			let missing = false;
			for (const id of allSelectedIds) {
				const record = visibleById.get(id);
				if (record) expectedRecords.push(record);
				else missing = true;
			}
			const freshCache = createLiveSourceCheckCache();
			const dependsBefore = new Map(expectedRecords.map(record => [record.id, dependsEdgesSignature(info.db, [record.id])] as const));
			const freshResults = await mapLimit(expectedRecords, 4, record => freshRecordReady(info, ctx!, record, now, freshCache));
			const freshOk = new Map(expectedRecords.map((record, index) => [
				record.id,
				freshResults[index] === true && dependsEdgesSignature(info.db, [record.id]) === dependsBefore.get(record.id),
			] as const));
			if (missing || [...freshOk.values()].some(ok => !ok)) {
				const validResident = residentSelection.cards.filter(card => freshOk.get(card.recordId) === true);
				const validRecall = recallCards.filter(card => freshOk.get(card.recordId) === true);
				const rebuiltResident = planOrderedResident(validResident, info);
				residentSelection = { ...rebuiltResident, reused: residentSelection.reused, completeCards: validResident };
				recallPlan = planRecallCards(validRecall, info);
				recallCards = recallPlan.cards;
			}
		}
		const finalInfo = await resolveInfo(ctx, grantInput);
		if ('unavailable' in finalInfo || !finalInfo.allowed) return emptyResult(finalInfo, mode);
		if (!bindingMatches(finalInfo.binding, info.binding) || finalInfo.configVersion !== info.configVersion
			|| finalInfo.pinConfigVersion !== info.pinConfigVersion || finalInfo.effective.recallLimit !== info.effective.recallLimit
			|| finalInfo.effective.residentBudgetTokens !== info.effective.residentBudgetTokens
			|| finalInfo.effective.recallBudgetTokens !== info.effective.recallBudgetTokens
			|| finalInfo.effective.residentEnabled !== info.effective.residentEnabled
			|| finalInfo.effective.recallEnabled !== info.effective.recallEnabled || !finalConfigConsistent(finalInfo)) {
			return emptyResult(finalInfo, mode);
		}
		// 最后一次异步来源核验结束后同步复核每个选中条目的当前版本、依赖、来源能力、有效期与冲突/取代关系。
		const finalNow = rt.now();
		const liveFinalResident = residentSelection.cards.filter(card => finalCardLive(finalInfo, ctx!, card, finalNow));
		const liveFinalRecall = recallCards.filter(card => finalCardLive(finalInfo, ctx!, card, finalNow));
		const finalRelationLosers = finalRelationDisqualifiedSync(
			finalInfo, ctx!, [...liveFinalResident, ...liveFinalRecall], finalNow, signals.conditionText, rejectedVisibleIds,
		);
		const finalResident = liveFinalResident.filter(card => !finalRelationLosers.has(card.recordId));
		const finalRecall = liveFinalRecall.filter(card => !finalRelationLosers.has(card.recordId));
		if (finalResident.length !== residentSelection.cards.length) {
			const rebuiltResident = planOrderedResident(finalResident, finalInfo);
			residentSelection = { ...rebuiltResident, reused: residentSelection.reused, completeCards: finalResident };
		}
		if (finalRecall.length !== recallCards.length) {
			recallPlan = planRecallCards(finalRecall, finalInfo);
			recallCards = recallPlan.cards;
		}
		const selection = selectionFromPlans(finalInfo, residentSelection, recallPlan);
		const diagnostics: MemoryV2QuickDiagnostics = {
			...emptyDiagnostics(mode), vector: vectorStatus, residentReused,
			candidatesBeforeLimit, candidatesAfterLimit, expanded,
			selectedResident: residentSelection.cards.length, selectedRecall: recallCards.length,
			elapsedMs: performance.now() - started,
		};
		return resultOf(info, selection, residentSelection.cards, recallCards, diagnostics);
	}

	async function restore(ctx: MemoryV2Context | undefined, input: MemoryV2QuickRestoreInput): Promise<MemoryV2QuickResult> {
		const started = performance.now();
		const info = await resolveInfo(ctx, input);
		if ('unavailable' in info) {
			return resultOf(undefined, null, [], [], { ...emptyDiagnostics('restore-invalid'), elapsedMs: performance.now() - started }, { allowed: false, reason: info.unavailable, effective: null, binding: null, configVersion: 0 });
		}
		if (!info.allowed) {
			return resultOf(info, emptySelection(info), [], [], { ...emptyDiagnostics('empty'), elapsedMs: performance.now() - started }, { reason: info.reason });
		}
		const selection = input.selection;
		const compatible = selection !== undefined && selection !== null
			&& selection.templateVersion === MEMORY_V2_PROMPT_VERSION
			&& selection.budgetVersion === MEMORY_V2_BUDGET_VERSION
			&& selection.queryHash === info.queryHash
			&& bindingMatches(selection.binding, info.binding)
			&& selection.configVersion === info.configVersion
			&& selection.pinConfigVersion === info.pinConfigVersion
			&& selection.recallLimit === info.effective.recallLimit
			&& selection.resident.budgetTokens === info.effective.residentBudgetTokens
			&& selection.recall.budgetTokens === info.effective.recallBudgetTokens
			&& selection.resident.enabled === info.effective.residentEnabled
			&& selection.recall.enabled === info.effective.recallEnabled;
		if (!compatible) {
			const empty = emptySelection(info);
			return resultOf(info, empty, [], [], { ...emptyDiagnostics('restore-invalid'), elapsedMs: performance.now() - started });
		}
		const now = rt.now();
		const signals = buildSignals({
			instruction: input.instruction, steeringTexts: input.steeringTexts,
			recentTexts: input.recentTexts, presentTexts: input.presentTexts, activeSubject: input.activeSubject,
		});
		const liveCache = createLiveSourceCheckCache();
		const validated = await validateItems(info, ctx!, selection, now, {
			allowRefresh: false, queryText: signals.conditionText, dateFilter: signals.dateFilter, cache: liveCache, canceled: signals,
		});
		// 异步来源核验后再次确认开关、授权、接收方与配置未变化；失效时安全返回空选择。
		const latest = await resolveInfo(ctx, { instruction: input.instruction, steeringTexts: input.steeringTexts, grant: input.grant });
		if ('unavailable' in latest || !latest.allowed) {
			return 'unavailable' in latest
				? resultOf(undefined, null, [], [], { ...emptyDiagnostics('restore-invalid'), elapsedMs: performance.now() - started }, { allowed: false, reason: latest.unavailable, effective: null, binding: null, configVersion: 0 })
				: resultOf(latest, emptySelection(latest), [], [], { ...emptyDiagnostics('empty'), elapsedMs: performance.now() - started }, { reason: latest.reason });
		}
		if (!bindingMatches(latest.binding, info.binding) || latest.configVersion !== info.configVersion
			|| latest.pinConfigVersion !== info.pinConfigVersion || latest.effective.recallLimit !== info.effective.recallLimit
			|| latest.effective.residentBudgetTokens !== info.effective.residentBudgetTokens
			|| latest.effective.recallBudgetTokens !== info.effective.recallBudgetTokens
			|| latest.effective.residentEnabled !== info.effective.residentEnabled
			|| latest.effective.recallEnabled !== info.effective.recallEnabled || !finalConfigConsistent(latest)) {
			return resultOf(latest, emptySelection(latest), [], [], { ...emptyDiagnostics('restore-invalid'), elapsedMs: performance.now() - started });
		}
		// 最后一次异步来源核验后同步核对当前条目、依赖、来源、有效期与冲突/取代关系，失效条目不得恢复。
		const restoreNow = rt.now();
		const liveRestoreResident = validated.resident.filter(card => finalCardLive(latest, ctx!, card, restoreNow));
		const liveRestoreRecall = validated.recall.filter(card => finalCardLive(latest, ctx!, card, restoreNow));
		const restoreRelationLosers = finalRelationDisqualifiedSync(
			latest, ctx!, [...liveRestoreResident, ...liveRestoreRecall], restoreNow, signals.conditionText, validated.rejectedIds,
		);
		const restoreResident = liveRestoreResident.filter(card => !restoreRelationLosers.has(card.recordId));
		const restoreRecall = liveRestoreRecall.filter(card => !restoreRelationLosers.has(card.recordId));
		let residentPlan = planOrderedResident(restoreResident.sort((a, b) => a.order - b.order), info);
		const recallCandidates = filterRecallPresence(
			restoreRecall.sort((a, b) => a.order - b.order).map((card, index) => ({ ...card, order: index })),
			signals, residentPlan.cards,
		);
		let recallPlan = planRecallCards(recallCandidates, info);
		const mergeOverflow = (
			previousOverflow: readonly MemoryV2BudgetOverflow[],
			selectedCards: readonly MemoryV2QuickCard[],
			plan: RecallPlan,
		): RecallPlan => {
			const selected = new Set(selectedCards.map(card => card.id));
			const merged = [...plan.preview.overflow];
			const seen = new Set(merged.map(item => item.id ?? item.title));
			for (const item of previousOverflow) {
				if (item.id && selected.has(item.id)) continue;
				const key = item.id ?? item.title;
				if (seen.has(key)) continue;
				seen.add(key);
				merged.push(item);
			}
			return { ...plan, preview: { ...plan.preview, overflow: merged }, overflow: merged };
		};
		residentPlan = mergeOverflow(selection.resident.overflow, residentPlan.cards, residentPlan);
		recallPlan = mergeOverflow(selection.recall.overflow, recallPlan.cards, recallPlan);
		const rebuilt = selectionFromPlans({ ...info, queryHash: selection.queryHash }, residentPlan, recallPlan);
		rebuilt.queryHash = selection.queryHash;
		rebuilt.residentCount = rebuilt.resident.items.length;
		rebuilt.recallCount = rebuilt.recall.items.length;
		const diagnostics: MemoryV2QuickDiagnostics = {
			...emptyDiagnostics(selection.residentCount === 0 && selection.recallCount === 0 ? 'empty' : 'restore'),
			selectedResident: residentPlan.cards.length, selectedRecall: recallPlan.cards.length,
			residentReused: true, elapsedMs: performance.now() - started,
		};
		return resultOf(info, rebuilt, residentPlan.cards, recallPlan.cards, diagnostics);
	}

	async function validate(ctx: MemoryV2Context | undefined, input: MemoryV2QuickValidateInput): Promise<MemoryV2QuickValidateResult> {
		const info = await resolveInfo(ctx, { instruction: input.instruction ?? '', steeringTexts: input.steeringTexts, grant: input.grant });
		if ('unavailable' in info) return { valid: false, reason: info.unavailable };
		if (!info.allowed) return { valid: false, reason: info.reason || 'read-denied' };
		const selection = input.selection;
		if (!selection || selection.templateVersion !== MEMORY_V2_PROMPT_VERSION || selection.budgetVersion !== MEMORY_V2_BUDGET_VERSION
			|| selection.queryHash !== info.queryHash
			|| !bindingMatches(selection.binding, info.binding) || selection.configVersion !== info.configVersion
			|| selection.pinConfigVersion !== info.pinConfigVersion || selection.recallLimit !== info.effective.recallLimit
			|| selection.resident.budgetTokens !== info.effective.residentBudgetTokens || selection.recall.budgetTokens !== info.effective.recallBudgetTokens
			|| selection.resident.enabled !== info.effective.residentEnabled || selection.recall.enabled !== info.effective.recallEnabled) {
			return { valid: false, reason: 'selection-changed' };
		}
		const ids = [...selection.resident.items, ...selection.recall.items].map(item => `${item.scope}:${item.recordId}:${item.alias}`);
		if (new Set(ids).size !== ids.length) return { valid: false, reason: 'item-duplicate' };
		const now = rt.now();
		const signals = buildSignals({ instruction: input.instruction ?? '', steeringTexts: input.steeringTexts });
		const liveCache = createLiveSourceCheckCache();
		let validated;
		try {
			validated = await validateItems(info, ctx!, selection, now, {
				allowRefresh: false, queryText: signals.conditionText, dateFilter: signals.dateFilter, cache: liveCache, canceled: signals,
			});
		} catch {
			return { valid: false, reason: 'validate-error' };
		}
		// 异步来源核验结束后再次确认总开关、授权、接收方、配置与记录版本仍一致。
		const latest = await resolveInfo(ctx, { instruction: input.instruction ?? '', steeringTexts: input.steeringTexts, grant: input.grant });
		if ('unavailable' in latest) return { valid: false, reason: latest.unavailable };
		if (!latest.allowed) return { valid: false, reason: latest.reason || 'authorization-changed' };
		if (!bindingMatches(latest.binding, info.binding) || latest.configVersion !== info.configVersion
			|| latest.pinConfigVersion !== info.pinConfigVersion || latest.effective.recallLimit !== info.effective.recallLimit
			|| latest.effective.residentBudgetTokens !== info.effective.residentBudgetTokens
			|| latest.effective.recallBudgetTokens !== info.effective.recallBudgetTokens
			|| latest.effective.residentEnabled !== info.effective.residentEnabled
			|| latest.effective.recallEnabled !== info.effective.recallEnabled || !finalConfigConsistent(latest)) {
			return { valid: false, reason: 'selection-changed' };
		}
		if (validated.invalidResident || validated.invalidRecall) return { valid: false, reason: 'item-invalid' };
		// 最后一次异步来源核验后同步核对当前条目、依赖、来源、有效期与冲突/取代关系；任何失效或落败条目都必须让选择失效。
		const validateNow = rt.now();
		const liveValidatedResident = validated.resident.filter(card => finalCardLive(latest, ctx!, card, validateNow));
		const liveValidatedRecall = validated.recall.filter(card => finalCardLive(latest, ctx!, card, validateNow));
		const validateRelationLosers = finalRelationDisqualifiedSync(
			latest, ctx!, [...liveValidatedResident, ...liveValidatedRecall], validateNow, signals.conditionText, validated.rejectedIds,
		);
		const validatedResident = liveValidatedResident.filter(card => !validateRelationLosers.has(card.recordId));
		const validatedRecall = liveValidatedRecall.filter(card => !validateRelationLosers.has(card.recordId));
		if (validatedResident.length !== validated.resident.length || validatedRecall.length !== validated.recall.length) {
			return { valid: false, reason: 'item-invalid' };
		}
		const residentCards = validatedResident.sort((a, b) => a.order - b.order);
		const recallCards = validatedRecall.sort((a, b) => a.order - b.order);
		if (residentCards.length !== selection.resident.items.length || recallCards.length !== selection.recall.items.length) {
			return { valid: false, reason: 'item-missing' };
		}
		const residentPlan = planOrderedResident(residentCards, info);
		const recallPlan = planRecallCards(recallCards, info);
		if (residentPlan.cards.length !== residentCards.length || recallPlan.cards.length !== recallCards.length) {
			return { valid: false, reason: 'budget-exceeded' };
		}
		return { valid: true, residentCards, recallCards };
	}

	return { prepare, restore, validate };
}

export function quickSelectionFromDeliveries(deliveries: readonly { kind: string }[]): MemoryV2QuickSelection | undefined {
	const collected = collectMemoryV2Selection(deliveries);
	return collected.found && collected.complete ? collected.selection : undefined;
}
