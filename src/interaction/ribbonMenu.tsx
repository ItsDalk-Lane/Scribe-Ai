import { addIcon, removeIcon, type Plugin } from 'obsidian';
import brandIcon from '../../docs/brand/scribe-ribbon.png';
import { RibbonMenu, type RibbonAction } from '../ui/RibbonMenu';
import { createHostContentRoot } from '../ui/host/createHostContentRoot';

const icon = 'scribe-ai-ribbon';
const label = 'Scribe Ai';

export function registerRibbonMenu(plugin: Plugin, actions: readonly RibbonAction[]) {
	addIcon(icon, `<image href="${brandIcon}" width="100" height="100"/>`);
	const slot = plugin.addRibbonIcon(icon, label, () => {});
	slot.classList.add('scribe-ribbon-slot');
	slot.removeAttribute('aria-label');
	slot.empty();
	const { app } = plugin;
	const root = createHostContentRoot(slot, { root: slot, keyboard: { keymap: app.keymap, parentScope: app.scope } });
	root.render(<RibbonMenu icon={icon} label={label} actions={actions}/>);
	plugin.register(() => {
		root.unmount();
		removeIcon(icon);
	});
}
