import type { ComponentProps } from 'react';
import type { QuickAction, QuickEntry } from '../../orchestration/settings/quickActions';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Popover } from '../../ui/Popover';
import { tr } from '../skills/dialog';

const keepSelection: ComponentProps<typeof Popover>['onPointerDown'] = event => {
	if (event.button === 0) event.preventDefault();
};

function QuickMenu({ entries, owner, name, action, group }: {
	entries: QuickEntry[]; owner: string; name: string; action: (entry: QuickAction) => void; group?: true;
}) {
	const trigger = group
		? <Button variant="ghost" size="sm" className="scribe-quick-group-trigger">{name}<Icon name="chevron-down" size="sm" /></Button>
		: <IconButton className="scribe-quick-more" icon="ellipsis" size="sm" aria-label={name} />;
	return <Popover trigger={trigger} openOnHover delay={0} closeDelay={180} side="bottom" align="end" sideOffset={2}
		raised collisionPadding={6} initialFocus={false} finalFocus={false} onPointerDown={keepSelection}
		className="scribe-quick-menu" aria-label={name} data-scribe-quick-owner={owner}>
		{entries.map(entry => entry.kind === 'group'
			? <QuickMenu key={entry.id} owner={owner} name={entry.name} entries={entry.children} action={action} group />
			: <Button key={entry.id} size="sm" variant="ghost" onClick={() => action(entry)}>{entry.name}</Button>)}
	</Popover>;
}

export function QuickToolbar({ anchor, owner, entries, limit, dismiss, copy, action }: {
	anchor: ComponentProps<typeof Popover>['anchor']; owner: string; entries: QuickEntry[]; limit: number;
	dismiss: () => void; copy: (cut: boolean) => void; action: (entry: QuickAction) => void;
}) {
	return <Popover anchor={anchor} open raised side="top" align="start" sideOffset={7} collisionPadding={6}
		initialFocus={false} finalFocus={false} onPointerDown={keepSelection} onAnchorHidden={dismiss}
		onOpenChange={open => { if (!open) dismiss(); }} className="scribe-quick-toolbar" role="group"
		data-scribe-quick-owner={owner} aria-label={tr('选区快捷操作', 'Selection quick actions')}>
		<IconButton className="scribe-quick-clipboard" variant="ghost" icon="copy" aria-label={tr('复制', 'Copy')} title={tr('复制', 'Copy')}
			size="sm" onClick={() => copy(false)} />
		<IconButton className="scribe-quick-clipboard" variant="ghost" icon="scissors" aria-label={tr('剪切', 'Cut')} title={tr('剪切', 'Cut')}
			size="sm" onClick={() => copy(true)} />
		{entries.length > 0 && <span aria-hidden="true" className="scribe-quick-divider" />}
		{entries.slice(0, limit).map(entry => entry.kind === 'group'
			? <QuickMenu key={entry.id} owner={owner} name={entry.name} entries={entry.children} action={action} group />
			: <Button key={entry.id} size="sm" variant="ghost" onClick={() => action(entry)}>{entry.name}</Button>)}
		{entries.length > limit && <QuickMenu owner={owner} name={tr('更多', 'More')} entries={entries.slice(limit)} action={action} />}
	</Popover>;
}
