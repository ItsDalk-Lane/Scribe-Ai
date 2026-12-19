import { tr } from '../locales/translate';
import type { ComponentProps } from 'react';
import type { AnnotationKind } from '../../orchestration/annotations/model';
import type { QuickAction, QuickEntry } from '../../orchestration/settings/quickActions';
import { annotationIconName } from '../../ui/AnnotationCard';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Popover } from '../../ui/Popover';
import { annotationKindLabel } from '../annotations/overlays';

const keepSelection: ComponentProps<typeof Popover>['onPointerDown'] = event => {
	if (event.button === 0) event.preventDefault();
};

function QuickMenu({ entries, owner, name, action, group }: {
	entries: QuickEntry[]; owner: string; name: string; action: (entry: QuickAction) => void; group?: true;
}) {
	const trigger = group
		? <Button variant="ghost" size="sm" className="scribe-quick-group-trigger">{name}<Icon name="chevron-right" size="sm" /></Button>
		: <IconButton className="scribe-quick-more" icon="ellipsis-vertical" size="sm" variant="ghost" aria-label={name} />;
	return <Popover trigger={trigger} openOnHover delay={0} closeDelay={180} side={group ? 'right' : 'bottom'} align={group ? 'start' : 'end'} sideOffset={2}
		raised collisionPadding={6} initialFocus={false} finalFocus={false} onPointerDown={keepSelection}
		className="scribe-quick-menu" aria-label={name} data-scribe-quick-owner={owner}>
		{entries.map(entry => entry.kind === 'group'
			? <QuickMenu key={entry.id} owner={owner} name={entry.name} entries={entry.children} action={action} group />
			: <Button key={entry.id} size="sm" variant="ghost" onClick={() => action(entry)}>{entry.name}</Button>)}
	</Popover>;
}

export function QuickToolbar({ anchor, owner, entries, limit, dismiss, copy, action, dialog, annotate, collisionArea }: {
	anchor: ComponentProps<typeof Popover>['anchor']; owner: string; entries: QuickEntry[]; limit: number;
	collisionArea?: ComponentProps<typeof Popover>['collisionArea'];
	dismiss: () => void; dialog?: () => void; copy: (cut: boolean) => void; action: (entry: QuickAction) => void;
	/** 评论与备注：点后工具栏隐藏，弹出悬浮输入框 */
	annotate?: (kind: AnnotationKind) => void;
}) {
	return <Popover anchor={anchor} open raised side="bottom" align="start" sideOffset={7} collisionPadding={6} collisionArea={collisionArea}
		initialFocus={false} finalFocus={false} onPointerDown={keepSelection} onAnchorHidden={dismiss}
		onOpenChange={open => { if (!open) dismiss(); }} className="scribe-quick-toolbar" role="group"
		data-scribe-quick-owner={owner} aria-label={tr('selection-quick-actions')}>
		{dialog && <IconButton className="scribe-quick-clipboard" variant="ghost" icon="message-circle" aria-label={tr('dialog-mode')}
			title={tr('dialog-mode')} size="sm" onClick={dialog} />}
		{annotate && (['comment', 'remark'] as const).map(kind => <IconButton key={kind} className="scribe-quick-clipboard" variant="ghost"
			icon={annotationIconName[kind]} aria-label={annotationKindLabel(kind)} title={annotationKindLabel(kind)} size="sm" onClick={() => annotate(kind)} />)}
		<IconButton className="scribe-quick-clipboard" variant="ghost" icon="copy" aria-label={tr('copy')} title={tr('copy')}
			size="sm" onClick={() => copy(false)} />
		<IconButton className="scribe-quick-clipboard" variant="ghost" icon="scissors" aria-label={tr('cut')} title={tr('cut')}
			size="sm" onClick={() => copy(true)} />
		{entries.length > 0 && <span aria-hidden="true" className="scribe-quick-divider" />}
		{entries.slice(0, limit).map(entry => entry.kind === 'group'
			? <QuickMenu key={entry.id} owner={owner} name={entry.name} entries={entry.children} action={action} group />
			: <Button key={entry.id} size="sm" variant="ghost" onClick={() => action(entry)}>{entry.name}</Button>)}
		{entries.length > limit && <QuickMenu owner={owner} name={tr('more')} entries={entries.slice(limit)} action={action} />}
	</Popover>;
}
