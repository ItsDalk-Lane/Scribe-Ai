import { useMemo, useState } from 'react';
import { Icon } from './Icon';
import { IconButton } from './IconButton';
import { Menu, MenuItem } from './Menu';
import { useHostDocument } from './host/PortalProvider';

export interface RibbonAction {
	icon: string;
	label: string;
	run: () => void;
}

export function RibbonMenu({ icon, label, actions }: { icon: string; label: string; actions: readonly RibbonAction[] }) {
	const [open, setOpen] = useState(false);
	const doc = useHostDocument();
	// The menu opens outside the narrow ribbon even when the ribbon clips its descendants.
	const collisionArea = useMemo(() => doc ? { root: doc.body } : undefined, [doc]);
	return <Menu className="scribe-ribbon-menu" side="right" align="start" sideOffset={9}
		open={open} onOpenChange={setOpen} onAnchorHidden={() => setOpen(false)} collisionArea={collisionArea}
		openOnHover delay={90} closeDelay={160}
		trigger={<IconButton icon={icon} aria-label={label} variant="ghost" size="sm" className="scribe-ribbon-trigger"/>}>
		{actions.map(action => <MenuItem key={action.icon} label={action.label} aria-label={action.label}
			data-tooltip-position="right" data-tooltip-delay="0" data-tooltip-gap="10" onClick={action.run}>
			<Icon name={action.icon} size="md"/>
		</MenuItem>)}
	</Menu>;
}
