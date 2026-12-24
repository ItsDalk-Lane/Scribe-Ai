import type { PromptSection, PromptSource } from './promptXml';
import type { SkillCatalogEntry } from './deliveredSkills';
import type { SavedSkillText, SavedSkillsDelivery } from './contextDelivery';
import { approvedPlanContent } from '../../interaction/chatPlan';
import { bindSkillMentions, isSkillMentionAt, SkillAccessChangedError, SkillSteeringError } from '../../skills/mentions';
import { createHash, randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { isAbsolute, win32 } from 'node:path';
import { listSkillFiles, skillDirectory } from '../../skills/discovery';
import type { DiscoveredSkill } from '../../skills/discovery';
import { parseSkillReadReceipt, skillReadDigest as fingerprint } from '../../skills/readReceipt';
import { SKILL_LIBRARY } from '../storage/paths';
import type { Message, SkillMention, SkillSettings, TaskRequest } from '../../types';
import type { SkillRegistry } from './skills';
import { compilePathGlob } from '../../tools/support/pathGlob';
import { isSkillListing, omittedSkillContent } from '../../tools/skillTools';
import { deferredInvokeName, unwrapToolCall } from '../../tools/deferredTools';

const installer = 'scribe:skill-installer';
const pageSize = 20_000;
/** 单个技能目录检查点的元数据条数与文本字节上限（与 promptContext 的检查点校验一致）。 */
export const SKILL_CATALOG_MAX_ENTRIES = 512;
export const SKILL_CATALOG_MAX_BYTES = 64 * 1024;
const skillDocPageSize = 50_000;
const scanNotice = 'Skill scan encountered issues; the current catalog may be incomplete, though listed skills remain usable.';
const sessionReference = /^s_[\w-]{12}$/u;

const modelSourceByKind: Record<NonNullable<DiscoveredSkill['sourceKind']>, string> = {
	builtin: 'built-in',
	agent: 'agent-created',
	system: 'system-imported',
	local: 'local',
	github: 'GitHub',
	installer: 'chat-installer',
	vault: 'vault',
};

function modelSource({ sourceLabel, sourceKind }: DiscoveredSkill) {
	if (sourceKind && sourceKind !== 'vault' && sourceKind !== 'local') return modelSourceByKind[sourceKind];
	if (sourceKind === 'local' && !isAbsolute(sourceLabel) && !win32.isAbsolute(sourceLabel)) return modelSourceByKind.local;
	if (sourceLabel.startsWith('笔记库 · ')) return 'vault · ' + sourceLabel.slice('笔记库 · '.length);
	if (!isAbsolute(sourceLabel) && !win32.isAbsolute(sourceLabel)) return sourceLabel;
	return 'shared directory ' + (win32.basename(sourceLabel.split(' · ', 1)[0]!) || 'root');
}

/** 还原到原位置的一份技能正文：说明文件是 skill-instructions 段落，其他文件是普通回执正文。 */
export type SkillPage = { section: PromptSection } | { content: string };
/** 历史各轮已交付技能正文的回放结果：点选的按消息锚点（首条请求为空串，插话为编号），回执按它在本轮消息里的位置。 */
export interface SkillReplay {
	selected: Map<string, PromptSection>;
	/** 交付过并仍有效的配套文件清单回执：按消息位置。 */
	listings: Map<number, string>;
	receipts: Map<number, SkillPage>;
}

/** 说明文件以 skill-instructions 段落交付；其他文件是普通回执正文。 */
const instructionOf = (page: SkillPage | undefined): PromptSection | undefined => page && 'section' in page ? page.section : undefined;
const contentOf = (page: SkillPage): string => 'section' in page ? page.section.text : page.content;

/** 用户点选的技能正文与来源。首次交付与回放共用同一拼法，回放才能与当初发送逐字节一致。 */
function selectedPage(skill: Pick<DiscoveredSkill, 'name' | 'managed' | 'sourceLabel'>, reference: string, content: string): { text: string; source: PromptSource } {
	return { text: `Skill ${skill.name} (id ${reference})\n${content}`, source: { kind: 'skill', fingerprint: fingerprint(content),
		path: skill.managed ? `${SKILL_LIBRARY}/${skill.managed}/SKILL.md` : `${skill.sourceLabel}/SKILL.md` } };
}

/** 技能回执交付给模型的内容。首次交付与回放共用同一拼法，回放才能与当初发送逐字节一致。 */
function skillPage(skill: Pick<DiscoveredSkill, 'name' | 'managed' | 'sourceLabel'>, reference: string, file: string, offset: number, raw: string, files?: string): SkillPage {
	const instruction = file === 'SKILL.md';
	const end = offset + (instruction ? skillDocPageSize : pageSize);
	const text = `${skill.name} (id ${reference}) · ${file}\n${raw.slice(offset, end)}`
		+ (end < raw.length ? `\nNext page offset=${end}` : '')
		+ (instruction && offset === 0 && files !== undefined ? `\nCompanion files:\n${files}` : '');
	if (!instruction) return { content: text };
	return { section: { tag: 'skill-instructions', text, source: { kind: 'skill', fingerprint: fingerprint(raw),
		path: skill.managed ? `${SKILL_LIBRARY}/${skill.managed}/${file}` : `${skill.sourceLabel}/${file}` } } };
}

/** 已交付过的技能正文在原位置无法原样恢复时，用这一句占位：不补发新版，也不暗示它仍然有效。 */
const unavailableSkill = (name: string, reference: string, file: string) => `Skill ${name} (id ${reference}) · ${file}\n`
	+ 'This skill text was delivered earlier but is omitted now: it is no longer authorized for this request, or its file has changed since then. '
	+ 'Read it again with read_skill if this turn allows.';

export function skillCatalogVersion(skill: Pick<DiscoveredSkill, 'id' | 'name' | 'description'> & { sourceLabel: string }): string {
	return createHash('sha256').update(JSON.stringify([skill.id, skill.name, modelSource(skill as DiscoveredSkill), skill.description])).digest('hex');
}

export function renderSkillCatalog(items: DiscoveredSkill[], settings: SkillSettings, window?: number, available = items,
	limits?: { tokens: number; chars: number }) {
	const tokenLimit = limits ? limits.tokens : Math.min(settings.catalogBudgetMaxTokens, window ? Math.max(1, Math.floor(window * settings.catalogBudgetPercent / 100)) : Infinity);
	const charLimit = limits ? limits.chars : window ? Infinity : 8_000;
	const names = new Map<string, number>();
	for (const { name, enabled } of available) if (enabled) names.set(name, (names.get(name) ?? 0) + 1);
	const rows = items.filter((s) => s.enabled && s.implicit).map((skill) => ({
		id: skill.id,
		version: skillCatalogVersion(skill),
		name: skill.name,
		selector: (names.get(skill.name) ?? 0) > 1 || sessionReference.test(skill.name) ? { name: skill.name, source: modelSource(skill) } : skill.name,
		description: Array.from(skill.description),
	}));
	const render = (row: typeof rows[number], length: number) => JSON.stringify([row.selector, row.description.slice(0, length).join('')]);
	const lineCost = (line: string) => ({
		tokens: Math.ceil((Buffer.byteLength(line) + 1) / 4),
		chars: window ? 0 : Array.from(line).length + 1,
	});
	function fits(length: number) {
		let tokens = 0, chars = 0;
		for (const row of rows) {
			const cost = lineCost(render(row, length));
			tokens += cost.tokens; chars += cost.chars;
			if (tokens > tokenLimit || chars > charLimit) return false;
		}
		return true;
	}
	// 先给每项留出名称和来源，再尽量均分说明长度。连名称也放不下时才省略整项。
	let low = 0, high = rows.reduce((max, row) => Math.max(max, Math.min(1024, row.description.length)), 0);
	if (fits(high)) low = high;
	else {
		while (low < high) {
			const middle = Math.ceil((low + high) / 2);
			if (fits(middle)) low = middle;
			else high = middle - 1;
		}
	}
	let tokens = 0, chars = 0;
	const kept: string[] = [], omitted: string[] = [];
	const entries: { id: string; version: string; line: string }[] = [];
	for (const row of rows) {
		const line = render(row, low), cost = lineCost(line);
		if (tokens + cost.tokens > tokenLimit || chars + cost.chars > charLimit) omitted.push(row.name);
		else { kept.push(line); entries.push({ id: row.id, version: row.version, line }); tokens += cost.tokens; chars += cost.chars; }
	}
	return { listed: kept.length, list: kept.join('\n'), omitted, shortened: rows.some((row) => row.description.length > low),
		entries, items: rows.map(({ id, version }) => ({ id, version })),
		tokenLimit, charLimit, usedTokens: tokens, usedChars: chars };
}

/** 技能目录条目按稳定的元数据条数和文本字节上限分批，确保每个检查点都能写入和读回。 */
export function skillCatalogBatches<T extends { line: string }>(entries: readonly T[],
	maxEntries = SKILL_CATALOG_MAX_ENTRIES, maxBytes = SKILL_CATALOG_MAX_BYTES) {
	const batches: T[][] = [];
	let current: T[] = [];
	let bytes = 0;
	let skipped = 0;
	for (const entry of entries) {
		const lineBytes = Buffer.byteLength(entry.line);
		const nextBytes = current.length ? bytes + 1 + lineBytes : lineBytes;
		if (current.length && (current.length >= maxEntries || nextBytes > maxBytes)) {
			batches.push(current);
			current = [];
			bytes = 0;
		}
		if (!current.length && lineBytes > maxBytes) { skipped++; continue; }
		bytes = current.length ? bytes + 1 + lineBytes : lineBytes;
		current.push(entry);
	}
	if (current.length) batches.push(current);
	return { batches, skipped };
}

function listItems(items: DiscoveredSkill[], offset: number, reference: (skill: DiscoveredSkill) => string, incomplete: boolean) {
	return JSON.stringify({ total: items.length, ...(incomplete && { incomplete, notice: scanNotice }),
		items: items.slice(offset, offset + 50).map((skill) => ({ name: skill.name, source: modelSource(skill), description: skill.description, id: reference(skill) })) });
}

export function createSkillRun(registry: SkillRegistry, request: TaskRequest, window: number | undefined, signal: AbortSignal,
	taskId: string = randomUUID(), work?: (active: boolean) => void, sessionId = taskId, selectedIds?: readonly string[]) {
	const delivered = new Set<string>();
	const committed = new Map<string, SkillMention[]>();
	let bindings = new Map<string, SkillMention[]>();
	const primaryScope = request.skillScope ?? registry.scope(request.refs);
	const primaryNotePaths = request.skillNotePaths ?? registry.notePaths(request.refs);
	let scope = primaryScope;
	let notePaths = primaryNotePaths;
	let explicit = new Map<string, string>();
	const inheritedById = new Map(request.inheritedSkills?.map((skill) => [skill.id, skill.name]));
	const wasInherited = (id: string, name: string) => Boolean(request.subagentCallerTaskId && (request.inheritedSkills
		? inheritedById.get(id) === name : request.inheritedSkillIds?.includes(id)));
	let delegated = { inheritedSkills: [] as Pick<SkillMention, 'id' | 'name'>[], skillScope: primaryScope, skillNotePaths: primaryNotePaths };
	let creatorId: string | undefined;
	let pending = new Map<string, string>();
	// 续读一致性由运行时记录，模型不再回传续读凭据。
	const readHashes = new Map<string, string>();
	const selected = selectedIds?.length ? new Set(selectedIds) : undefined;
	const catalog = async () => {
		const result = await registry.inspect([], '', scope);
		return selected ? { ...result, items: result.items.filter(skill => selected.has(skill.id)) } : result;
	};
	const scopedReference = ({ id, name }: DiscoveredSkill, scope: string) => 's_' + createHash('sha256')
		.update(JSON.stringify([scope, id, name])).digest('base64url').slice(0, 12);
	const reference = (skill: DiscoveredSkill) => scopedReference(skill, sessionId);
	const matchers = new Map<string, ReturnType<typeof compilePathGlob>>();
	function canAutoUse(skill: DiscoveredSkill, paths = notePaths): boolean {
		return skill.implicit && (!skill.paths?.length || (paths.length > 0 && skill.paths.some((pattern) => {
			let matches = matchers.get(pattern);
			if (!matches) {
				matches = compilePathGlob(pattern.endsWith('/') ? pattern + '**' : pattern);
				matchers.set(pattern, matches);
			}
			return paths.some(matches);
		})));
	}
	const usable = (skill: DiscoveredSkill) => skill.enabled && (canAutoUse(skill) || (skill.manual && explicit.get(skill.id) === skill.name));
	/** 已随请求交付过的短标识 → 技能标识。短标识按会话编号算出，分叉后续聊仍要认得历史正文里出现过的旧标识。 */
	const knownReferences = new Map<string, string>();
	function byReference(items: DiscoveredSkill[], id: string | undefined) {
		// 恢复旧任务仍认原来的完整标识。短标识碰撞时拒绝读取；仍须通过当前授权，旧标识本身不授予任何权限。
		const matches = id ? items.filter((skill) => skill.id === id || reference(skill) === id || scopedReference(skill, taskId) === id
			|| knownReferences.get(id) === skill.id) : [];
		return matches.length === 1 ? matches[0] : undefined;
	}
	async function accessible(id: string, source?: string) {
		const { items } = await catalog();
		const exact = source === undefined ? byReference(items, id) : undefined;
		if (exact && usable(exact)) return exact;
		if (!exact && (source !== undefined || !sessionReference.test(id))) {
			const named = items.filter((skill) => skill.name === id && usable(skill) && (source === undefined || modelSource(skill) === source));
			if (named.length === 1) return named[0]!;
			if (named.length > 1) throw new Error(source === undefined ? 'Multiple skills share this name; specify the source from the catalog or use the id returned by list_skills.'
				: 'Multiple skills share this name in that source; use the id returned by list_skills.');
		}
		throw new Error('Skill is disabled, outside this turn’s scope, or requires explicit user selection.');
	}
	const files = async (s: DiscoveredSkill) => {
		if (s.managed) return (await registry.library.listFiles(s.managed)).join('\n');
		if (s.id === installer) return 'SKILL.md';
		return (await listSkillFiles(skillDirectory(s))).join('\n');
	};
	const rememberTransmission = () => {
		for (const [id, mentions] of bindings) committed.set(id, mentions);
	};
	return {
		rememberTransmission,
		rememberCommitted(messages: Message[]) {
			// 已保存插话也证明首条请求已送达，即使退出时还未保存紧随其后的模型回复。
			if (!committed.has('') && messages.some((m) => (m.role === 'assistant' && !m.local)
				|| (m.role === 'user' && m.id?.startsWith('steer:')))) {
				committed.set('', request.skillMentions ?? []);
			}
			for (const m of messages) if (m.role === 'user' && m.id?.startsWith('steer:') && !committed.has(m.id)) {
				committed.set(m.id, m.skillMentions ?? []);
			}
		},
		/**
		 * 组装这次请求交付的技能正文。earlier 是本任务此前真正发出过的那份记录（后续步骤与续做），route 是当前的模型路由与工作区。
		 * 记录里已交付的条目原样沿用：换了接收方，或文件、配套清单后来变了，原位置只说明它已失效，不拿新版顶替；没交付过的照常交付。
		 */
		async project(messages: Message[], autoAllowed: boolean, earlier?: SavedSkillsDelivery, route = '') {
			const inputs = [{ id: '', text: request.conversationSource ? '' : approvedPlanContent(request)?.instruction ?? request.instruction, mentions: request.skillMentions ?? [], scope: primaryScope, paths: primaryNotePaths },
				...messages.flatMap((m) => m.id?.startsWith('steer:') && m.role === 'user' && (m.skillInputLength !== undefined || m.skillScope || m.skillNotePaths)
					? [{ id: m.id, text: m.content.slice(0, m.skillInputLength ?? 0), mentions: m.skillMentions ?? [], scope: m.skillScope ?? [], paths: m.skillNotePaths ?? [] }] : [])];
			scope = [...new Set(inputs.flatMap((input) => input.scope))];
			notePaths = [...new Set(inputs.flatMap((input) => input.paths))];
			const { items, issues } = await catalog();
			const inherited = items.filter(skill => skill.enabled && skill.manual && (selected?.has(skill.id) || wasInherited(skill.id, skill.name)));
			if (selected && inherited.length !== selected.size) throw new Error('钩子选定的技能已停用或不在本轮范围内。');
			const chosen = new Map(inherited.map((skill) => [skill.id, skill]));
			// 用户已在上级选定同名来源，分派中的文字不重新选择或扩大这些授权。
			const inheritedNames = new Set([...inheritedById.values(), ...inherited.map((skill) => skill.name)]);
			const scopeKey = (folders: string[]) => JSON.stringify([...new Set(folders)].sort());
			const scoped = new Map([[scopeKey(scope), items]]);
			bindings = new Map();
			const requiredBy = new Map<string, string>();
			const selectedAt = new Map(inherited.map(({ id }) => [id, '']));
			for (const input of inputs) {
				if (!input.text.includes('$')) continue;
				const previous = committed.get(input.id);
				try {
					const key = scopeKey(input.scope);
					let local = scoped.get(key);
					if (!local) {
						local = await registry.list([], '', input.scope);
						scoped.set(key, local);
					}
					const selectable = inheritedNames.size ? local.filter((skill) => !inheritedNames.has(skill.name)) : local;
					const mentions = previous ?? bindSkillMentions(input.text,
						input.mentions.filter((mention) => !inheritedNames.has(mention.name)), selectable);
					bindings.set(input.id, mentions);
					for (const mention of mentions) {
						const skill = selectable.find((s) => s.id === mention.id && s.name === mention.name && s.manual && s.enabled);
						if (!skill || !isSkillMentionAt(input.text, mention)) continue;
						if (request.subagentCallerTaskId && !canAutoUse(skill, input.paths) && !wasInherited(skill.id, skill.name)) {
							if (previous) continue;
							throw new Error(`技能「${skill.name}」仅限用户点选，本次分派没有这项选择。`);
						}
						chosen.set(skill.id, skill);
						if (!selectedAt.has(skill.id)) selectedAt.set(skill.id, input.id);
						if (!previous && !requiredBy.has(skill.id)) requiredBy.set(skill.id, input.id);
					}
				} catch (error) {
					if (!input.id || signal.aborted) throw error;
					throw new SkillSteeringError(input.id, error instanceof Error ? error.message : '插话中选择的技能不可用。');
				}
			}
			creatorId = items.find((s) => registry.isCreator(s))?.id;
			const automatic = autoAllowed ? items.filter((skill) => skill.enabled && canAutoUse(skill)) : [];
			const autoIds = new Set(automatic.map((skill) => skill.id));
			const authorized = items.filter((item) => chosen.has(item.id) || autoIds.has(item.id));
			// 开场只固定全库等稳定技能；随活动笔记、引用文件或路径范围适用的局部技能放到关联任务附近，随范围复核。
			const isLocalSkill = (skill: DiscoveredSkill) => Boolean(skill.projectScoped || skill.paths?.length);
			const stableAutomatic = automatic.filter((skill) => !isLocalSkill(skill));
			const localAutomatic = automatic.filter(isLocalSkill);
			const notes = new Map<string, { text: string; source?: PromptSource }[]>();
			const contents = new Map<string, { id: string; file: string; hash: string }>();
			const track = (id: string, file: string, value: string) => {
				contents.set(id + '\0' + file, { id, file, hash: fingerprint(value) });
				readHashes.set(id + '\0' + file, fingerprint(value));
			};
			pending = new Map();
			// 本任务已交付过的短标识照旧使用：续做（尤其是分叉后的续做）时正文与中断前逐字节一致，模型此前拿到的标识也仍能用来读取。
			const deliveredReferences = new Map<string, string>();
			for (const item of [...(earlier?.selected ?? []).flatMap(({ items }) => items), ...(earlier?.receipts ?? []).map(({ item }) => item)]) {
				knownReferences.set(item.reference, item.id);
				deliveredReferences.set(`${item.id}\0${item.file}`, item.reference);
			}
			const ref = (skill: DiscoveredSkill, file: string) => deliveredReferences.get(`${skill.id}\0${file}`) ?? reference(skill);
			// 这次请求的记录沿用本任务此前的条目，再补上这次新交付的：只记标识、位置、接收方与版本指纹，不保存正文。
			const selectedTexts = new Map<string, SavedSkillsDelivery['selected'][number]>();
			// 本任务此前交付过的回执原样留在记录里（原接收方、原版本）；这次新交付的再补进来。
			const earlierReceipts = new Map(earlier?.receipts.map((entry) => [entry.index, entry] as const));
			const receipts = new Map<number, SavedSkillsDelivery['receipts'][number]>(earlierReceipts);
			const earlierListings = new Map(earlier?.listings.map((entry) => [entry.index, entry] as const));
			const listings = new Map<number, SavedSkillsDelivery['listings'][number]>(earlierListings);
			for (const s of chosen.values()) {
				signal.throwIfAborted();
				let content: string;
				try { content = await registry.read(s); } catch (error) {
					signal.throwIfAborted();
					if (selected?.has(s.id)) throw error;
					const owner = requiredBy.get(s.id);
					if (owner === '') throw error;
					if (owner) throw new SkillSteeringError(owner, error instanceof Error ? error.message : '插话中选择的技能不可读。');
					chosen.delete(s.id);
					continue;
				}
				track(s.id, 'SKILL.md', content);
				const key = selectedAt.get(s.id) ?? '';
				// 逐条留存来源，拼接只在发送时进行，正文与原来完全一致。
				const page = selectedPage(s, ref(s, 'SKILL.md'), content);
				// 本任务已交付过这份正文：记录沿用原条目。换了接收方，或文件后来改了，原位置只说明它已失效，不补发新版。
				const group = earlier?.selected.find(({ anchor }) => anchor === key);
				const delivered = group?.items.find(({ id }) => id === s.id);
				const stale = delivered !== undefined && (group!.route !== route || delivered.name !== s.name
					|| delivered.digest !== page.source.fingerprint);
				notes.set(key, [...(notes.get(key) ?? []), stale ? { text: unavailableSkill(delivered.name, delivered.reference, 'SKILL.md') }
					: { text: page.text, source: page.source }]);
				const previous = selectedTexts.get(key);
				selectedTexts.set(key, { anchor: key, route: previous?.route ?? group?.route ?? route, items: [...(previous?.items ?? []),
					delivered ?? { id: s.id, name: s.name, reference: ref(s, 'SKILL.md'), file: 'SKILL.md', offset: 0, digest: page.source.fingerprint }] });
				if (s.managed) pending.set('manual:' + s.id, s.managed);
			}
			explicit = new Map([...chosen].map(([id, skill]) => [id, skill.name]));
			const outgoing: Message[] = [];
			const optionsNow = registry.options();
			const stableState = renderSkillCatalog(stableAutomatic, optionsNow, window, authorized);
			const localState = renderSkillCatalog(localAutomatic, optionsNow, window, authorized, {
				tokens: Math.max(0, stableState.tokenLimit - stableState.usedTokens),
				chars: Math.max(0, stableState.charLimit - stableState.usedChars),
			});
			const entries: SkillCatalogEntry[] = [...stableState.entries.map((entry) => ({ ...entry })),
				...localState.entries.map((entry) => ({ ...entry, projectScoped: true as const }))];
			const state = {
				listed: stableState.listed + localState.listed,
				list: [stableState.list, localState.list].filter(Boolean).join('\n'),
				omitted: [...stableState.omitted, ...localState.omitted],
				shortened: stableState.shortened || localState.shortened,
				entries,
				items: [...stableState.items, ...localState.items.map((item) => ({ ...item, projectScoped: true as const }))],
			};
			registry.reportBudget({ listed: state.listed, omitted: state.omitted, shortened: state.shortened });
			const listingCalls = new Map(messages.flatMap((m) => m.role === 'assistant' ? m.toolCalls ?? [] : [])
				.map(unwrapToolCall).filter((call) => isSkillListing(call.name)).map((call) => [call.id, call]));
			const fileLists = new Map<string, string>();
			for (const [index, m] of messages.entries()) {
				const listed = m.role === 'tool' && m.toolCallId ? listingCalls.get(m.toolCallId) : undefined;
				if (m.role === 'tool' && !m.isError && (isSkillListing(m.toolName) || listed)) {
					const call = listed;
					const args = call?.input as { id?: string; offset?: number } | undefined;
					let content = 'This skill catalog is stale; re-query under current permissions.';
					if (autoAllowed && args && call && (m.toolName === call.name || m.toolName === deferredInvokeName)) {
						if (call.name === 'list_skills' && args.id === undefined) content = listItems(authorized, args.offset ?? 0, reference, issues.length > 0);
						else {
							const s = byReference(authorized, args.id);
							if (s) try {
								// 本任务此前交付过这份清单：核对后原样沿用，不按当前目录重新生成；换了接收方，或配套清单已变，原位置只留说明。
								const recorded = earlierListings.get(index);
								if (recorded && recorded.id === s.id) {
									if (recorded.route !== route) content = omittedSkillContent;
									else if (await files(s) === recorded.files) {
										content = recorded.files;
										fileLists.set(s.id, recorded.files);
									} else content = 'Companion files have changed; please re-read.';
								} else {
									content = await files(s);
									fileLists.set(s.id, content);
									listings.set(index, { index, basis: autoIds.has(s.id) ? 'auto' : 'selected', route, id: s.id, files: content });
								}
							} catch { signal.throwIfAborted(); }
						}
					}
					outgoing.push({ ...m, content });
					continue;
				}
				const receipt = m.role === 'tool' && m.toolName === 'read_skill' && !m.isError ? parseSkillReadReceipt(m.content) : undefined;
				if (!receipt) {
					outgoing.push(m.role === 'tool' && m.toolName === 'read_skill' && !m.isError
						? { ...m, content: 'Re-read this skill file under current permissions.' } : m);
					continue;
				}
				// 通过授权与版本核对的回执按交付时的拼法还原；没通过的只给出原因，不交付正文。
				let page: SkillPage | undefined;
				let failure = 'Unable to read skill file.';
				const s = authorized.find((skill) => skill.id === receipt.id);
				// 本任务此前交付过这条回执：记录沿用原条目，配套清单也按交付时的那一份核对。
				const recorded = earlierReceipts.get(index);
				const delivered = recorded?.item.id === receipt.id && recorded.item.file === receipt.file ? recorded : undefined;
				try {
					if (!s) throw new Error('Skill is disabled or authorization was revoked.');
					const raw = await registry.read(s, receipt.file);
					if (fingerprint(raw) !== receipt.digest) throw new Error('File content changed; please re-read.');
					track(s.id, receipt.file, raw);
					let names: string | undefined;
					if (receipt.file === 'SKILL.md' && receipt.offset === 0) {
						try { names = await files(s); }
						catch { signal.throwIfAborted(); }
					}
					// 同一任务的后续步骤与续做只沿用已交付的那一版：换了接收方，或交付时列出的配套清单已变，原位置只留省略说明，不补发新版。
					if (delivered && (delivered.route !== route || delivered.item.name !== s.name)) throw new Error(omittedSkillContent);
					if (delivered?.item.files !== undefined && names !== delivered.item.files) throw new Error('Companion files have changed; please re-read.');
					// 交付时没有列出配套文件（不是首页，或当时列不出来）：续做时也不补上，保持与当初交付的同一份。
					if (delivered && delivered.item.files === undefined) names = undefined;
					if (names !== undefined) fileLists.set(s.id, names);
					page = skillPage(s, ref(s, receipt.file), receipt.file, receipt.offset, raw, names);
					if (s.managed && receipt.offset === 0 && receipt.file === 'SKILL.md' && !explicit.has(s.id)) pending.set('auto:' + m.toolCallId, s.managed);
					if (!delivered) receipts.set(index, { index, basis: autoIds.has(s.id) ? 'auto' : 'selected', route,
						item: { id: s.id, name: s.name, reference: ref(s, receipt.file), file: receipt.file, offset: receipt.offset, digest: receipt.digest,
							...(names !== undefined && { files: names }) } });
				} catch (error) { failure = error instanceof Error ? error.message : failure; }
				const instruction = instructionOf(page);
				if (instruction) outgoing.push({ ...m, content: '', promptSections: [instruction] });
				else outgoing.push({ ...m, content: page ? contentOf(page) : failure });
			}
			const projectedScope = scope;
			const projectedPaths = notePaths;
			const beforeSend = authorized.length ? async () => {
				const grants = () => {
					const prefs = registry.options();
					return JSON.stringify([prefs.sharedDirectories, prefs.disabledIds]);
				};
				const initialGrants = grants();
				const fresh = new Map((await registry.list([], '', projectedScope)).map((s) => [s.id, s]));
				for (const old of authorized) {
					const now = fresh.get(old.id);
					if (!now?.enabled || now.name !== old.name || now.sourceLabel !== old.sourceLabel || now.description !== old.description
						|| (chosen.has(old.id) && !now.manual) || (autoIds.has(old.id) && !canAutoUse(now, projectedPaths))) {
						throw new SkillAccessChangedError('发送前技能权限或目录已变化。');
					}
				}
				try {
					for (const { id, file, hash } of contents.values()) {
						if (fingerprint(await registry.read(fresh.get(id)!, file)) !== hash) throw new Error();
					}
					for (const [id, names] of fileLists) {
						if (await files(fresh.get(id)!) !== names) throw new Error();
					}
				} catch {
					signal.throwIfAborted();
					throw new SkillAccessChangedError('发送前技能文件已变化。');
				}
				if (initialGrants !== grants()) throw new SkillAccessChangedError('核对期间技能权限已变化。');
			} : undefined;
			return { messages: outgoing, guidance: state.list,
				catalog: { items: state.items, listed: state.entries, omitted: state.omitted.length },
				instructionsByMessage: notes, beforeSend, authorizedNames: authorized.map(({ name }) => name),
				delivered: { scope: [...projectedScope], paths: [...projectedPaths], selected: [...selectedTexts.values()],
					receipts: [...receipts.values()].sort((a, b) => a.index - b.index), listings: [...listings.values()].sort((a, b) => a.index - b.index) } };
		},
		/**
		 * 历史各轮实际交付过的技能正文：按交付时的范围重新核对授权，重新读取并核对版本指纹与配套文件清单。
		 * 只回放给当初交付的同一个接收方。仍有效的还原当初交付的同一份文字；失效的点选正文在原位置留一句说明，失效的回执不还原，都不拿新版顶替。
		 */
		async replay(delivery: SavedSkillsDelivery, autoAllowed: boolean, route: string): Promise<SkillReplay> {
			const result: SkillReplay = { selected: new Map(), listings: new Map(), receipts: new Map() };
			for (const item of [...delivery.selected.flatMap(({ items }) => items), ...delivery.receipts.map(({ item }) => item)]) {
				knownReferences.set(item.reference, item.id);
			}
			let available: DiscoveredSkill[] = [];
			try { available = await registry.list([], '', delivery.scope); } catch { signal.throwIfAborted(); }
			// 按交付时的范围重新核对授权，重新读取并核对版本指纹与配套文件清单；换了接收方或任何一项不成立就不还原。
			const usable = (owner: string, id: string, basis: 'auto' | 'selected') => owner === route
				&& available.some((candidate) => candidate.enabled && candidate.id === id
					&& (basis === 'auto' ? autoAllowed && canAutoUse(candidate, delivery.paths) : candidate.manual));
			/** 交付时列出的配套文件清单与现在一致才算仍有效。 */
			const unchanged = async (skill: DiscoveredSkill, recorded: string) => {
				try { return await files(skill) === recorded; } catch { signal.throwIfAborted(); return false; }
			};
			const read = async ({ route: owner, item }: { route: string; item: SavedSkillText }, basis: 'auto' | 'selected') => {
				const skill = available.find((candidate) => candidate.id === item.id && candidate.name === item.name);
				if (!skill || !usable(owner, item.id, basis)) return undefined;
				try {
					const raw = await registry.read(skill, item.file);
					if (fingerprint(raw) !== item.digest || (item.files !== undefined && !(await unchanged(skill, item.files)))) return undefined;
					return { skill, raw };
				} catch { signal.throwIfAborted(); return undefined; }
			};
			for (const group of delivery.selected) {
				const pages = await Promise.all(group.items.map(async (item) => {
					const found = await read({ route: group.route, item }, 'selected');
					return found ? selectedPage(found.skill, item.reference, found.raw) : undefined;
				}));
				// 点选的正文失效时在原位置留一句说明，与同一任务后续步骤的说法一致；仍有效的带上原来的来源。
				const sources = pages.flatMap((page) => { const source = page?.source; return source ? [source] : []; });
				result.selected.set(group.anchor, { tag: 'skill-instructions',
					text: pages.map((page, index) => page?.text ?? unavailableSkill(group.items[index]!.name, group.items[index]!.reference, group.items[index]!.file)).join('\n\n'),
					...(sources.length && { sources }) });
			}
			for (const entry of delivery.receipts) {
				const found = await read(entry, entry.basis);
				if (found) result.receipts.set(entry.index, skillPage(found.skill, entry.item.reference, entry.item.file, entry.item.offset, found.raw, entry.item.files));
			}
			// 交付过并仍获授权的配套文件清单回到它自己的位置，内容是交付时的那一份。
			for (const entry of delivery.listings) {
				const skill = available.find((candidate) => candidate.id === entry.id);
				if (skill && usable(entry.route, entry.id, entry.basis) && await unchanged(skill, entry.files)) result.listings.set(entry.index, entry.files);
			}
			return result;
		},
		delegation() {
			return { inheritedSkills: delegated.inheritedSkills.map((skill) => ({ ...skill })),
				skillScope: [...delegated.skillScope], skillNotePaths: [...delegated.skillNotePaths] };
		},
		async accept(messages: Message[]) {
			rememberTransmission();
			// 只有模型收到本轮消息后，才允许向下一级转交实际点选的来源。
			delegated = {inheritedSkills:[...explicit].filter(([id, name]) => !request.subagentCallerTaskId
				|| wasInherited(id, name))
				.map(([id, name]) => ({id, name})), skillScope: [...scope], skillNotePaths: [...notePaths]};
			for (const [key, name] of pending) {
				if (delivered.has(key) || (key.startsWith('auto:') && !messages.some((m) => m.toolCallId === key.slice(5)))) continue;
				delivered.add(key);
				await registry.library.recordUse(name, key.startsWith('auto:') ? 'auto' : 'manual').catch(() => {});
			}
		},
		canUse(name: string) {
			if (name === 'OpenSkillApp') return [...explicit.keys()].some(id => id !== installer);
			if (name === 'propose_skill') return !!creatorId && explicit.has(creatorId) && (!request.subagentCallerTaskId || wasInherited(creatorId, 'skill-creator'));
			if (name === 'install_skill' || name === 'list_curated_skills') return explicit.has(installer);
			return true;
		},
		async list(offset: number) {
			const { items, issues } = await catalog();
			return listItems(items.filter(usable), offset, reference, issues.length > 0);
		},
		async files(id: string) { return files(await accessible(id)); },
		async appAsset(id: string, file: string) {
			const skill = await accessible(id);
			if (!skill.managed || explicit.get(skill.id) !== skill.name) throw new Error('Explicitly select an installed app skill in this turn first.');
			return registry.read(skill, file);
		},
		async read(id: string, file: string, offset: number, sourceLabel?: string) {
			const skill = await accessible(id, sourceLabel);
			const { source, text } = await registry.readForCall(skill, file);
			const hash = fingerprint(text);
			if (offset > text.length || (offset > 0 && readHashes.get(skill.id + '\0' + file) !== hash)) {
				throw new Error('Skill file changed or offset is invalid; read from the beginning.');
			}
			return `Read skill ${skill.name} (${modelSource(skill)}) · ${file}\n${JSON.stringify({
				id: skill.id, file, offset, digest: hash, name: skill.name, fileDigest: source === text ? hash : fingerprint(source),
			})}`;
		},
		async propose(content: string, checkAccess?: () => void) {
			if (!creatorId || !explicit.has(creatorId) || !registry.isCreator(await accessible(creatorId))) throw new Error('Select the built-in skill-creator skill first.');
			return registry.propose(content, signal, work, checkAccess);
		},
		async install(source: string, checkOutbound?: () => void, checkAccess?: () => void) {
			if (!explicit.has(installer)) throw new Error('Select the chat skill-installer entry first.');
			return registry.install(source, signal, work, checkOutbound, checkAccess);
		},
	};
}

export type SkillRun = ReturnType<typeof createSkillRun>;
