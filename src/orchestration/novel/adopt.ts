import { novelAfter, novelStale, planTargets } from './ai/targets';
import { novelVisibility } from './ai/context';
import {
	approvedIndexes, cardBranch, cardValue, checkedIndexes, sceneRelations, sceneTarget,
	type AdoptionPreview, type NovelCard, type Receipt, type SceneRelation,
} from './cards';
import { BookEdit } from './edit';
import { asList, readMarkdown } from './format/markdown';
import { novelFingerprint, relationKeys } from './format/schema';
import { batchDigest, type Adoption } from './journal';
import type { Snapshot } from './library';
import { stepFields, type Relation } from './model';
import { memoryKeys, recordIsCurrent } from './records';
import type { NovelRow } from './ai/types';

function sourceChanges(snapshot: Snapshot, card: NovelCard) {
	const {book} = snapshot;
	const changed: string[] = [];
	const fingerprints: string[] = [];
	// Moving a chapter or choosing a different POV can hide an unchanged source. Recheck the
	// original target, including a newly created chapter that was partially accepted earlier.
	const request = {...card.request, fillOnly: false, selection: undefined};
	const newChapter = cardBranch(card)?.rows.find(row => row.create && row.kind === 'chapter');
	if (newChapter && book.notes.some(n => n.id === newChapter.noteId)) {
		request.noteId = newChapter.noteId;
		request.newCount = undefined;
	}
	const visibility = request.mode !== 'memory' && (request.step === 9 || request.step === 10)
		? novelVisibility(book, request, planTargets(book, request)) : undefined;
	for (const source of card.sources) {
		if (!source.noteId) continue;
		const note = book.notes.find(n => n.id === source.noteId);
		if (!note || note.readOnly || (note.kind === 'memory' && !recordIsCurrent(book, note))) {
			throw new Error('引用的资料已失效，请核对并重新生成。' + source.label);
		}
		if (visibility && source.source !== 'target' &&
			!visibility.visible(note, source.field, source.source === 'manual', note.fields[source.field] !== source.text)) {
			throw new Error('视点、章节顺序或生效范围已变化，请重新生成。' + source.label);
		}
		if (note.version !== source.version) {
			// Only a version change *of the cited field* requires a new decision. A shared file can have unrelated edits.
			if (source.source === 'target' && (note.fields[source.field] ?? '') === source.text) continue;
			changed.push(source.label);
			fingerprints.push(note.version);
		}
	}
	return {changed, fingerprints};
}

function checkRow(snapshot: Snapshot, card: NovelCard, row: NovelRow, created: Set<string>) {
	const {book} = snapshot;
	const {mode, step} = card.request;
	if (novelStale(book, row)) throw new Error('目标原文已改变，不能直接覆盖。请重新生成或将建议作为引用。');
	const found = book.notes.find(note => note.id === row.noteId);
	if (row.create && found && !created.has(row.noteId)) throw new Error('新条目的身份已被占用。');
	if (mode === 'memory') {
		if (row.kind !== 'memory' || !memoryKeys.some(k => k === row.field) || row.chapterId !== card.request.noteId) {
			throw new Error('记录所属的正文已改变。');
		}
	} else if (!stepFields[step].includes(row.field) && !(row.create && row.field === 'name')) {
		throw new Error('候选字段与步骤不匹配。');
	}
}

/** Resolve only the author's selections, against the original book, never another generated row. */
function applySceneChoices(edit: BookEdit, card: NovelCard, checked: Set<number>, changes: ReturnType<typeof sourceChanges>) {
	const {book} = edit.base;
	const rows = cardBranch(card)!.rows;
	const choices = (card.sceneLinks?.[card.branch] ?? []).filter(item => checked.has(item.index));
	const seen = new Set<string>();
	for (const choice of choices) {
		const {key, sceneId, index, targets} = choice;
		const row = rows[index]!;
		const token = JSON.stringify([sceneId, key]);
		if (card.request.step !== 8 || row.kind !== 'scene' || row.noteId !== sceneId || seen.has(token)
			|| !sceneRelations.includes(key) || (key !== 'chapters' && row.field !== key)) {
			throw new Error('场景与勾选的关联字段不匹配，请重新选择。');
		}
		seen.add(token);
		const original = book.notes.find(n => n.id === sceneId);
		const scene = edit.note(sceneId);
		if (original?.version !== choice.version || original?.path !== choice.path) {
			throw new Error('选择关联后场景有变化，请清除选择后重新核对。');
		}
		const ids = targets.map(target => {
			const note = book.notes.find(n => n.id === target.id);
			if (!note || note.readOnly || note.path !== target.path || note.version !== target.version
				|| note.fields.name !== target.name || !sceneTarget(key, note)) {
				throw new Error('关联对象已变化或类型不符，请清除选择后重新核对。' + target.path);
			}
			return note.id;
		});
		if (new Set(ids).size !== ids.length || (ids.length > 1 && key !== 'chapters' && key !== 'cast')) {
			throw new Error('当前关联存在重复或多余的选择。');
		}
		const candidate = scene.fields[key] ?? '';
		changes.fingerprints.push(novelFingerprint(JSON.stringify([choice, candidate])));
		if (!ids.length) {
			if (key === 'chapters' || !original?.links[key]?.length || original.fields[key] === candidate) {
				throw new Error('要解除的绑定与当前候选不符，请清除选择后重新核对。');
			}
			continue; // A changed plain-text field has already been unbound by BookEdit.field.
		}
		if (key !== 'chapters' && row.op !== 'set') throw new Error('局部改写不能替换整个字段的关联。');
		if (key !== 'chapters' && original?.fields[key] && JSON.stringify(original.links[key] ?? []) !== JSON.stringify(ids)) {
			changes.changed.push('「' + scene.fields.name + '」的' + row.label + '将整体改为所选笔记，原有自由文字及未识别的链接会被替换');
		}
		edit.link(sceneId, key, key === 'chapters' ? [...(scene.links.chapters ?? []), ...ids] : ids);
		if (key !== 'chapters' && candidate !== scene.fields[key]) {
			changes.changed.push('「' + scene.fields.name + '」的' + row.label + '将使用关联名称「' + scene.fields[key] + '」替换候选文字');
		}
	}
	if (card.request.step !== 8) return choices;
	for (const index of checked) {
		const row = rows[index]!;
		const key = row.field as SceneRelation;
		if (!sceneRelations.includes(key) || key === 'chapters') continue;
		const original = book.notes.find(n => n.id === row.noteId);
		if (!original || seen.has(JSON.stringify([row.noteId, key])) || original.fields[key] === edit.note(row.noteId).fields[key]) continue;
		if (original.links[key]?.length) {
			throw new Error('「' + original.fields.name + '」的' + row.label + '已有绑定。请指定关联、明确只采纳文字或取消勾选该字段。');
		}
		const raw = edit.base.files.get(original.path);
		if (raw && asList(readMarkdown(raw).values[relationKeys[key]]).some(value => value.includes('[['))) {
			changes.changed.push('「' + original.fields.name + '」的' + row.label + '包含未识别的链接，采纳文字会替换原链接');
		}
	}
	return choices;
}

/** Regenerate this exact plan against a fresh Vault snapshot on accept. The UI only approves a digest. */
export function planAdoption(snapshot: Snapshot, card: NovelCard, receipts: readonly Receipt[]) {
	const {book} = snapshot;
	const alt = cardBranch(card);
	if (card.bookId !== book.id || card.status !== 'complete' || card.rejected || !alt
		|| !['full', 'assist', 'memory'].includes(card.request.mode)) throw new Error('本条结果无法直接采纳。');
	const prior = receipts.filter(a => a.card === card.id);
	if (prior.some(a => a.branch !== card.branch)) throw new Error('已选用另一方案。如要混合，请将片段发给助手重新生成。');
	const created = new Set(prior.flatMap(a => a.rows.map(row => row.id)));
	const approved = approvedIndexes(card, receipts);
	const checked = new Set(checkedIndexes(card, receipts));
	if (!checked.size) throw new Error('请先选择要采纳的字段。');
	const changes = sourceChanges(snapshot, card);
	const edit = new BookEdit(snapshot);
	const groups = new Map<string, {row: NovelRow; fields: Record<string, string>}>();
	const adoption: Adoption = {card: card.id, branch: card.branch, rows: []};
	for (const index of checked) {
		const row = alt.rows[index];
		if (!row || approved.has(index)) throw new Error('所选项已变化。');
		checkRow(snapshot, card, row, created);
		const group = groups.get(row.noteId) ?? {row, fields: {}};
		if (group.row.kind !== row.kind || Object.prototype.hasOwnProperty.call(group.fields, row.field)) throw new Error('候选中存在重复目标。');
		group.fields[row.field] = novelAfter(row, cardValue(card, index));
		groups.set(row.noteId, group);
		adoption.rows.push({id: row.noteId, field: row.field, index, path: '', hash: ''});
	}
	for (const {row, fields} of groups.values()) {
		if (row.kind === 'memory') {
			const source = card.sources.find(s => s.noteId === row.chapterId && s.field === 'body' && s.source === 'target');
			const chapter = edit.note(row.chapterId!);
			if (chapter.kind !== 'chapter' || !source || chapter.version !== source.version) throw new Error('正文已变化，请重新提取故事记录。');
			if (memoryKeys.some(k => !fields[k]?.trim())) throw new Error('故事记录需要连同证据与知情范围一起确认。');
			fields.confirmed = 'true';
			fields.sourceVersion = chapter.version;
			if (card.request.newFact) fields.fact = 'true';
		}
		if (row.create && !created.has(row.noteId)) {
			if (row.kind !== 'memory' && !fields.name?.trim()) throw new Error('新建条目时，请一起勾选名称。');
			if (row.kind === 'world' && !fields.kind) throw new Error('新建设定时，请一起勾选类别。');
			// A deferred viewpoint must remain blank so the rest of this same proposal is still applicable.
			if (row.kind === 'scene') fields.pov ??= '';
			edit.add(row.kind, fields, row.noteId, row.chapterId);
		} else {
			for (const [key, value] of Object.entries(fields)) edit.field(row.noteId, key, value);
		}
	}
	const choices = applySceneChoices(edit, card, checked, changes);
	const {batch, final} = edit.plan('采纳 · 第 ' + card.request.step + ' 步', adoption);
	if (!batch.changes.length) throw new Error('所选内容与当前原文相同。');
	for (const {sceneId, key, targets} of choices) {
		if (key === 'chapters' || !targets.length) continue;
		const actual = final.book.notes.find(note => note.id === sceneId)?.fields[key];
		if (actual !== targets.map(target => target.name).join('、')) throw new Error('关联名称与预览不一致，已停止写入。');
	}
	for (const {id, field} of adoption.rows) {
		if (!['cast', 'pov', 'place', 'time'].includes(field)) continue;
		const original = book.notes.find(n => n.id === id);
		const revised = final.book.notes.find(n => n.id === id);
		const key = field as Relation;
		const unlinked = original?.links[key]?.filter(link => !revised?.links[key]?.includes(link));
		if (!unlinked?.length) continue;
		const names = unlinked.map(link => book.notes.find(n => n.id === link)?.fields.name ?? link);
		changes.changed.push('将解除「' + original?.fields.name + '」与 ' + names.join('、') + ' 的关联，采纳后可手动重新绑定');
	}
	for (const receipt of adoption.rows) {
		const note = final.book.notes.find(n => n.id === receipt.id)!;
		receipt.path = note.path;
		receipt.hash = novelFingerprint(note.fields[receipt.field] ?? '');
	}
	const preview: AdoptionPreview = {
		files: batch.changes.map(c => ({path: c.path, to: c.to, create: c.before === null})),
		changed: changes.changed,
		digest: novelFingerprint(JSON.stringify([book.root, book.id, batchDigest(batch), adoption, changes.fingerprints])),
	};
	return {preview, batch, final};
}

export function previewAdoption(snapshot: Snapshot, card: NovelCard, receipts: readonly Receipt[]): AdoptionPreview {
	try {
		return planAdoption(snapshot, card, receipts).preview;
	} catch (error) {
		return {files: [], changed: [], digest: '', error: error instanceof Error ? error.message : '暂时无法采纳。'};
	}
}
