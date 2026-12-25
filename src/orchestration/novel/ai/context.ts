import { linkedScenes, noteStep, notesOf, stepFields, type NovelBook, type NovelNote } from '../model';
import { factVisible, guideKeys, isStoryFact, memoryKeys, recordIsCurrent, recordKnownBy } from '../records';
import { labels } from './instructions';
import { reviewChapters, sourceId } from './review';
import type { NovelRef, NovelRequest, NovelSource } from './types';
import type { planTargets } from './targets';

const upstream = {
	1: [], 2: [1], 3: [1, 2], 4: [2, 3], 5: [3, 4], 6: [4, 5], 7: [3, 5], 8: [6, 3], 9: [8], 10: [], 11: [1],
} as const;
const recordFields: readonly string[] = [...memoryKeys, 'when'];
const characterBasics = ['name', 'role'];
const worldBasics = ['name', 'kind'];
const sceneBasics = ['name', 'pov', 'place', 'time', 'cast'];
const guideFields: readonly string[] = guideKeys;
const existingField = (n: NovelNote, key: string) => n.kind === 'memory' ? recordFields.includes(key)
	: n.kind === 'guide' ? guideFields.includes(key) : !!noteStep(n, key);

/** Return only information the selected viewpoint may use at this point in the manuscript. */
export function novelVisibility(book: NovelBook, r: NovelRequest, target: ReturnType<typeof planTargets>) {
	const current = target.notes[0];
	const all = new Map(book.notes.map(n => [n.id, n]));
	if (all.size !== book.notes.length) throw new Error('项目中有重复的笔记标识，请先核对。');
	const chapters = notesOf(book, 'chapter');
	const review = reviewChapters(chapters, r);
	const writing = r.step === 10 && !review;
	const scenes = review ? notesOf(book, 'scene').filter(n => !n.readOnly && n.links.chapters?.length && review.visible(n, 'name'))
		: writing ? (current ? linkedScenes(book, current.id) : []) : r.step === 9 ? target.notes : [];
	const sceneChapters = new Set(scenes.flatMap(scene => scene.links.chapters ?? []));
	const span = r.step === 9 ? chapters.filter(ch => sceneChapters.has(ch.id)) : [];
	const first = writing ? current : span[0];
	const unplaced = r.step === 9 && (span.length !== sceneChapters.size || scenes.some(s => !s.links.chapters?.length));
	const restricted = writing || r.step === 9;
	const previous = (chapter: NovelNote) => !restricted || (first ? chapter.order < first.order : writing && !current);
	const people = notesOf(book, 'person');
	const povIds = new Set(review ? [] : r.pov ? [r.pov] : scenes.flatMap(s => s.links.pov ?? []));
	const viewpoints = people.filter(p => povIds.has(p.id));
	if (povIds.size !== viewpoints.length) throw new Error('视点人物已失效，请重新选择。');
	// A typed name, a broken link or an unresolved group does not grant an omniscient view.
	// When several scenes share a chapter, a single unresolved perspective limits all of them.
	const unresolved = restricted && !r.pov && scenes.some(scene => {
		const raw = scene.fields.pov?.trim();
		return scene.readOnly || !!raw && !scene.links.pov?.length && !['全知视角', '全知', 'omniscient'].includes(raw);
	});
	const limited = unresolved || viewpoints.length > 0;
	const known = (note: NovelNote) => {
		const chapter = all.get(note.links.chapters?.[0] ?? '');
		if (unresolved || unplaced || note.readOnly || !chapter?.version || !previous(chapter) || !recordIsCurrent(book, note)) return false;
		if (review && !review.visible(note, 'evidence')) return false;
		if (writing && !factVisible(book, note, current, limited)) return false;
		if (r.step === 9 && !span.every(ch => factVisible(book, note, ch, limited))) return false;
		return viewpoints.every(p => recordKnownBy(book, note, p.id));
	};
	const safeScene = (n: NovelNote) => {
		if (r.step === 9) return target.notes.some(s => s.id === n.id);
		const bound = n.links.chapters ?? [];
		return !!bound.length && bound.every(id => {
			const chapter = all.get(id);
			return chapter?.kind === 'chapter' && (previous(chapter) || chapter.id === current?.id);
		});
	};
	const visible = (n: NovelNote, field: string, manual: boolean, excerpt: boolean) => {
		if (n.readOnly || !existingField(n, field)) return false;
		if (review && (!review.visible(n, field) || n.kind === 'scene' && field === 'plan' && book.status[9] === 'skip')) return false;
		if (n.kind === 'memory') return known(n);
		if (!restricted) return true;
		switch (n.kind) {
			case 'guide': return true;
			case 'chapter': return current?.id === n.id || previous(n) && !limited;
			case 'scene':
				if (writing && field === 'plan' && book.status[9] === 'skip') return false;
				return safeScene(n) && (!limited || scenes.includes(n)) || scenes.includes(n) && sceneBasics.includes(field);
			case 'world': return worldBasics.includes(field) || manual && excerpt;
			case 'person': return characterBasics.includes(field) || manual && excerpt
				&& !unresolved && (!limited || povIds.has(n.id));
			case 'premise': return ['genre', 'reader'].includes(field);
			default: return false;
		}
	};
	// A partially parsed or empty note may have only public fields today. Never grant the entire
	// file to the index when its kind can also hold private fields at this step.
	const whole = (n: NovelNote) => n.kind !== 'memory' && (n.kind === 'scene'
		? visible(n, 'plan', false, false) : !restricted || n.kind === 'chapter');
	return { current, all, writing, scenes, viewpoints, unresolved, known, safeScene, visible, whole, review };
}

export function novelSources(book: NovelBook, r: NovelRequest, target: ReturnType<typeof planTargets>) {
	const sources: NovelSource[] = [], omitted: string[] = [];
	const { current, all, writing, scenes, viewpoints, unresolved, known, safeScene, visible, review } = novelVisibility(book, r, target);
	const excluded = new Set(r.exclude), seen = new Set<string>();
	const positions = new Map(notesOf(book, 'chapter').map((n, i) => [n.id, i + 1]));
	const facts = new Map<string, number>();
	function recordTitle(n: NovelNote, field: string) {
		const chapterId = n.links.chapters?.[0] ?? '';
		const chapter = review?.names.get(chapterId) ?? '第 ' + positions.get(chapterId) + ' 章';
		const parts = [chapter];
		if (isStoryFact(n)) {
			if (!facts.has(n.id)) facts.set(n.id, facts.size + 1);
			parts.push('独立事实 ' + facts.get(n.id));
			// Do not reveal future boundaries to the current chapter. Planning and full reviews can see the timeline.
			if (!writing && r.step !== 9) {
				for (const [key, action] of [['starts', '生效'], ['learned', '知情'], ['ends', '失效']] as const) {
					const position = positions.get(n.fields[key] ?? '');
					if (position) parts.push('第 ' + position + ' 章' + action);
				}
			}
		}
		parts.push(field === 'summary' && isStoryFact(n) ? '内容' : labels[field] ?? field);
		return parts.join(' · ');
	}
	const add = (n: NovelNote, field: string, source: NovelSource['source'], text = n.fields[field], label?: string) => {
		if (n.readOnly || !text?.trim() || review && !review.visible(n, field)) return;
		const id = sourceId(n, field, text);
		if (seen.has(id) || source !== 'target' && (excluded.has(id) || excluded.has(n.id))) return;
		seen.add(id);
		const chapter = review?.names.get(n.kind === 'memory' ? n.links.chapters?.[0] ?? '' : n.id);
		const excerpt = chapter && n.kind === 'chapter' && text !== n.fields[field] ? '片段' : undefined;
		const title = n.kind === 'memory' ? recordTitle(n, field) : chapter ? [chapter, labels[field], excerpt].filter(Boolean).join(' · ')
			: review && !review.visible(n, 'name') ? labels[field] ?? field
				: label ?? [n.fields.name, labels[field] ?? field].filter(Boolean).join(' · ');
		sources.push({ id, noteId: n.id, field, source, text, version: n.version, label: title });
	};
	if (r.mode === 'memory') {
		// Extraction is deliberately grounded in a single saved chapter, with no creative materials.
		add(current!, 'body', 'target');
		return { sources, omitted };
	}
	if (unresolved) omitted.push('场景视点尚未绑定到人物，已排除前章原文和故事记录。请关联视点人物，或在生成设置里指定视点。');

	// Required originals, optional adjacent text. Avoid shipping a whole chapter twice for a local edit.
	for (const note of target.notes) {
		const original = note.fields[target.field] ?? '';
		if (r.selection) {
			const { from, to, text } = r.selection;
			add(note, target.field, 'target', text, '原选区');
			add(note, target.field, 'linked', original.slice(Math.max(0, from - 1200), from), '选区或插入点前文');
			add(note, target.field, 'linked', original.slice(to, to + 600), '选区或插入点后文');
		} else if (r.mode === 'review' || r.mode === 'discuss') {
			for (const key of stepFields[r.step]) add(note, key, r.mode === 'review' ? 'target' : 'linked');
		} else {
			for (const row of target.targets) if (row.noteId === note.id) add(note, row.field, 'target');
		}
	}
	const reference = (ref: NovelRef, source: 'manual' | 'retrieved') => {
		const note = all.get(ref.noteId);
		const raw = note?.fields[ref.field];
		const text = ref.text ?? raw;
		if (!note || ref.bookId !== undefined && ref.bookId !== book.id
			|| ref.version !== undefined && ref.version !== note.version || !raw || !text?.trim() || !raw.includes(text)
			|| note.kind === 'memory' && ref.field === 'evidence' && text !== raw
			|| !visible(note, ref.field, source === 'manual', text !== raw)) {
			omitted.push(source === 'manual' ? '引用不在本次可见范围内，或原文已变化。' : '检索片段失效或超出可见范围。');
			return;
		}
		add(note, ref.field, source, text, ref.label);
	};
	for (const ref of r.refs ?? []) reference(ref, 'manual');
	for (const [index, item] of (r.attachments ?? []).entries()) {
		const id = 'attachment:' + index;
		if (item.bookId !== undefined && item.bookId !== book.id) { omitted.push('已排除其他作品的讨论摘录。'); continue; }
		if (!excluded.has(id) && item.text.trim()) sources.push({ id, noteId: '', field: 'excerpt', label: item.label,
			text: item.text, source: 'manual', version: '' });
	}
	for (const note of notesOf(book, 'guide')) for (const field of guideFields) add(note, field, 'guide');
	for (const note of target.notes) {
		for (const key of stepFields[r.step]) if (key !== target.field || !r.selection) add(note, key, 'linked');
	}
	if (r.step >= 5 && r.step !== 6 && r.step !== 11) {
		for (const n of notesOf(book, 'memory').reverse()) {
			if (known(n)) {
				if (review) add(n, 'evidence', 'memory');
				for (const key of recordFields) add(n, key, 'memory');
			} else omitted.push('一条故事记录未确认、原文证据失效或超出可见范围。');
		}
	}
	if (review) {
		for (const chapter of review.chapters) {
			const why = review.skipped.get(chapter.id);
			if (why) omitted.push(review.names.get(chapter.id)! + ' · 未纳入正文（' + why + '）');
			else add(chapter, 'body', 'linked');
		}
	}
	const include = (note: NovelNote, keys: readonly string[]) => {
		for (const key of keys) if (visible(note, key, false, false)) add(note, key, 'linked');
	};
	for (const step of upstream[r.step]) {
		let populated = false;
		for (const note of book.notes) {
			if (noteStep(note, stepFields[step][0]) !== step) continue;
			if ((r.step === 5 || r.step === 7 || r.step === 9) && target.notes.length
				&& note.kind === current?.kind && !target.notes.includes(note)) continue;
			if (!note.readOnly && stepFields[step].some(key => note.fields[key]?.trim())) populated = true;
			include(note, stepFields[step]);
		}
		if (!populated) omitted.push('第 ' + step + ' 步尚无可用的前期资料，可以先起草，再核对假设。');
	}
	for (const scene of scenes) {
		if (writing || review) {
			include(scene, stepFields[8]);
			if (book.status[9] !== 'skip') include(scene, stepFields[9]);
			if (writing && !safeScene(scene)) omitted.push('跨章场景仅提供基础信息，事件和规划可能涉及后文。');
		}
		for (const id of [...scene.links.cast ?? [], ...scene.links.pov ?? [], ...scene.links.world ?? [],
			...scene.links.time ?? [], ...scene.links.place ?? []]) {
			const note = all.get(id);
			if (note?.kind === 'person') include(note, review ? [...stepFields[3], ...stepFields[5], ...stepFields[7]] : characterBasics);
			if (note?.kind === 'world') include(note, review ? stepFields[11] : worldBasics);
		}
	}
	if (r.step === 6 || r.step === 8) for (const note of notesOf(book, 'world')) include(note, stepFields[11]);
	if (writing && !scenes.length) omitted.push('本章尚未关联场景。');
	for (const ref of r.retrieved ?? []) {
		if (!review && ref.text && sources.some(s => s.noteId === ref.noteId && s.field === ref.field && s.text.includes(ref.text!))) {
			omitted.push('检索片段与已提供的原文重复，已合并。');
			continue;
		}
		reference(ref, 'retrieved');
	}
	return { sources, omitted: [...new Set(omitted)], viewpoints: viewpoints.map(v => v.fields.name).filter((name): name is string => !!name), review };
}
