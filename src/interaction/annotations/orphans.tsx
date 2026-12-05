import { ButtonComponent, FuzzySuggestModal, Modal, Notice, type TFile } from 'obsidian';
import { useState } from 'react';
import type ScribeAiPlugin from '../../main';
import type { AnnotationService } from '../../orchestration/annotations/service';
import { annotationTime, type Annotation } from '../../orchestration/annotations/model';
import { annotationIconName } from '../../ui/AnnotationCard';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { createHostDialogLayout } from '../../ui/host/nativeControls';
import { tr } from '../locales/translate';
import { isPublicVaultItem } from '../vaultSuggestions';
import { confirmAction } from '../ConfirmModal';
import { annotationErrorText } from './overlays';

const noteName = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/iu, '');

/** 宿主的模糊建议弹窗：在库内笔记里选一篇。 */
function chooseNote(plugin: ScribeAiPlugin): Promise<TFile | undefined> {
	return new Promise((resolve) => {
		const suggest = new (class extends FuzzySuggestModal<TFile> {
			private chosen = false;
			getItems() { return this.app.vault.getMarkdownFiles().filter(file => isPublicVaultItem(this.app.vault, file)); }
			getItemText(file: TFile) { return file.path; }
			onChooseItem(file: TFile) { this.chosen = true; resolve(file); }
			onClose() { super.onClose(); if (!this.chosen) resolve(undefined); }
		})(plugin.app);
		suggest.setPlaceholder(tr('annotations-assign-title'));
		suggest.open();
	});
}

/** 按旧路径分组列出找不到所属笔记的批注；没有时显示空状态。 */
export function OrphanGroups({ groups, busy = false, onAssign }: { groups: Map<string, Annotation[]>; busy?: boolean; onAssign: (oldPath: string) => void }) {
	if (!groups.size) return <EmptyState>{tr('annotations-orphans-empty')}</EmptyState>;
	return <>{[...groups].map(([path, records]) => <section key={path} className="scribe-annotation-orphan" aria-label={path}>
		<div className="scribe-annotation-orphan-head">
			<span className="scribe-annotation-orphan-path">{path}</span>
			<span className="scribe-annotation-orphan-count">{tr('annotations-count', { count: records.length })}</span>
			<Button size="sm" disabled={busy} onClick={() => onAssign(path)}>{tr('annotations-assign-note')}</Button>
		</div>
		<ul className="scribe-annotation-orphan-list">
			{records.map(record => <li key={record.id} className="scribe-annotation-orphan-item" data-kind={record.kind}>
				<Icon name={annotationIconName[record.kind]} size="sm" />
				<div>
					<div>{record.body}</div>
					<div className="scribe-annotation-orphan-quote"><span>{tr('annotation-original')}</span>{record.original}</div>
				</div>
				<span className="scribe-annotation-orphan-time">{annotationTime(record.createdAt)}</span>
			</li>)}
		</ul>
	</section>)}</>;
}

function OrphanList({ plugin, service }: { plugin: ScribeAiPlugin; service: AnnotationService }) {
	const [groups, setGroups] = useState(() => new Map(service.orphans()));
	const [busy, setBusy] = useState(false);
	async function assign(oldPath: string) {
		if (busy) return;
		const file = await chooseNote(plugin);
		if (!file || file.path === oldPath) return;
		setBusy(true);
		try {
			const count = service.recordsOf(oldPath).length;
			service.reassign(oldPath, file.path);
			setGroups(new Map(service.orphans()));
			new Notice(tr('annotations-assigned', { count, note: file.basename }));
		} catch (cause) {
			new Notice(annotationErrorText(cause));
		} finally {
			setBusy(false);
		}
	}
	return <OrphanGroups groups={groups} busy={busy} onAssign={oldPath => void assign(oldPath)}/>;
}

/** 命令「查看找不到所属笔记的批注」：按旧路径分组，每组可以指定一篇笔记。 */
export function openOrphanAnnotations(plugin: ScribeAiPlugin): void {
	const service = plugin.services.annotations;
	const modal = new Modal(plugin.app);
	modal.modalEl.addClass('scribe-annotation-orphans');
	const { body, actions } = createHostDialogLayout(modal.contentEl);
	const root = createModalContentRoot(modal, plugin.app.keymap, body);
	const close = () => modal.close();
	let closed = false;
	modal.onOpen = async () => {
		modal.titleEl.setText(tr('annotations-orphans-title'));
		new ButtonComponent(actions).setButtonText(tr('close')).onClick(close);
		root.render(<p className="scribe-settings-description">{tr('loading')}</p>);
		const ready = await service.load();
		if (closed) return;
		root.render(ready ? <OrphanList plugin={plugin} service={service}/>
			: <p className="scribe-settings-description" role="alert">{tr('annotations-unavailable')}</p>);
	};
	modal.onClose = () => {
		closed = true;
		root.unmount();
	};
	modal.open();
}

/** 第一次读到批注后：为找不到所属笔记的旧路径找候选笔记，候选唯一时请用户确认关联；其余留给上面的命令。 */
export function associateFoundNotes(plugin: ScribeAiPlugin): void {
	const run = async () => {
		const service = plugin.services.annotations;
		for (const [oldPath, group] of service.orphans()) {
			const found = await service.candidate(group);
			if (!found) continue;
			await new Promise<void>((resolve) => {
				confirmAction(plugin.app, {
					title: tr('annotations-associate-title'),
					message: tr('annotations-associate-message', { old: oldPath, note: noteName(found.path), found: found.found, total: group.length }),
					confirmText: tr('annotations-associate'), cancelText: tr('cancel'),
					onConfirm: () => {
						try { service.reassign(oldPath, found.path); }
						catch (cause) { new Notice(annotationErrorText(cause)); }
					},
					onClose: resolve,
				});
			});
		}
	};
	// 索引还没建好时文件都像不存在，等布局就绪再找。
	if (plugin.app.workspace.layoutReady) void run();
	else plugin.app.workspace.onLayoutReady(() => { void run(); });
}
