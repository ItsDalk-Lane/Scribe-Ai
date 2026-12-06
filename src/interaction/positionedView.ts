import type { Modal, Workspace } from 'obsidian';
import type { PanelLocation } from '../orchestration/settings/panelLocation';

export class PositionedView {
	private modal?: Modal;
	private opening?: { location: PanelLocation; done: Promise<void> };
	private disposed = false;

	constructor(
		private readonly workspace: Workspace,
		private readonly type: string,
		private readonly openModal: (onClose: () => void) => Modal,
	) {}

	open(location: PanelLocation): Promise<void> {
		if (this.disposed) return Promise.resolve();
		const previous = this.opening;
		if (previous?.location === location) return previous.done;
		const reveal = previous ? previous.done.catch(() => {}).then(() => this.reveal(location)) : this.reveal(location);
		const done = reveal.finally(() => { if (this.opening?.done === done) this.opening = undefined; });
		this.opening = { location, done };
		return done;
	}

	dispose(): void {
		this.disposed = true;
		this.modal?.close();
	}

	private async reveal(location: PanelLocation): Promise<void> {
		if (this.disposed) return;
		const { workspace, type } = this;
		const existing = workspace.getLeavesOfType(type);
		if (location === 'modal') {
			this.modal ??= this.openModal(() => { this.modal = undefined; });
			for (const leaf of existing) leaf.detach();
			return;
		}

		const root = location === 'left-sidebar' ? workspace.leftSplit : location === 'right-sidebar' ? workspace.rightSplit : workspace.rootSplit;
		const sameLocation = existing.find(leaf => leaf.getRoot() === root);
		const leaf = sameLocation ?? (location === 'editor-tab' ? workspace.getLeaf('tab')
			: location === 'left-sidebar' ? workspace.getLeftLeaf(false) : workspace.getRightLeaf(false));
		if (!leaf) throw new Error('No workspace leaf is available');
		try {
			if (!sameLocation) await leaf.setViewState({ type, active: true });
			if (!this.disposed) await workspace.revealLeaf(leaf);
		} catch (cause) {
			if (!sameLocation) leaf.detach();
			throw cause;
		}
		if (this.disposed) {
			if (!sameLocation) leaf.detach();
			return;
		}
		this.modal?.close();
		for (const other of existing) if (other !== leaf) other.detach();
	}
}
