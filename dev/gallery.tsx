import { ItemView, Modal, Notice, Scope, SecretComponent, type App, type Plugin, type WorkspaceLeaf } from 'obsidian';
import { createRoot } from 'react-dom/client';
import { Button } from '../src/ui/Button';
import { PortalProvider } from '../src/ui/host/PortalProvider';
import { GalleryContent } from './GalleryContent';

const viewType = 'scribe-ui-gallery';
const title = '界面组件展厅';

function mount(app: App, element: HTMLElement, scope: Scope, openModal?: () => void) {
	const root = createRoot(element);
	const mountNative = (host: HTMLDivElement) => { new SecretComponent(app, host).setValue(''); };
	root.render(<PortalProvider root={element} keyboard={{ keymap: app.keymap, parentScope: scope }}>
		{openModal && <p><Button onClick={openModal}>在原生弹窗中打开</Button></p>}
		<GalleryContent app={app} mountNative={mountNative}/>
	</PortalProvider>);
	return () => root.unmount();
}

class GalleryModal extends Modal {
	private unmount?: () => void;
	constructor(app: App, private closed: () => void) { super(app); }
	override onOpen() {
		this.setTitle(title);
		this.unmount = mount(this.app, this.contentEl, this.scope);
	}
	override onClose() {
		this.unmount?.();
		this.unmount = undefined;
		this.closed();
	}
}

class GalleryView extends ItemView {
	private unmount?: () => void;
	private modal?: GalleryModal;
	constructor(leaf: WorkspaceLeaf) {
		super(leaf);
		this.scope = new Scope(this.app.scope);
	}
	override getViewType() { return viewType; }
	override getDisplayText() { return title; }
	override getIcon() { return 'panels-top-left'; }
	override async onOpen() {
		this.unmount = mount(this.app, this.contentEl, this.scope ?? this.app.scope, () => {
			if (this.modal) return;
			this.modal = new GalleryModal(this.app, () => { this.modal = undefined; });
			this.modal.open();
		});
	}
	override async onClose() {
		this.modal?.close();
		this.unmount?.();
		this.unmount = undefined;
	}
}

export function registerGallery(plugin: Plugin) {
	const workspace = plugin.app.workspace;
	let disposed = false;
	let opening: Promise<void> | undefined;
	plugin.registerView(viewType, leaf => new GalleryView(leaf));
	plugin.register(() => {
		disposed = true;
		workspace.detachLeavesOfType(viewType);
	});
	async function open() {
		const existing = workspace.getLeavesOfType(viewType)[0];
		const leaf = existing ?? workspace.getLeaf('tab');
		if (!existing) await leaf.setViewState({ type: viewType, active: true });
		if (!disposed) await workspace.revealLeaf(leaf);
		else if (leaf.getViewState().type === viewType) leaf.detach();
	}
	plugin.addCommand({ id: 'open-ui-gallery', name: '打开界面组件展厅', callback: () => {
		opening ??= open().catch((error: unknown) => {
			if (!disposed) { console.error(error); new Notice('无法打开界面组件展厅。'); }
		}).finally(() => { opening = undefined; });
	} });
}
