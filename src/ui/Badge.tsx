import type { ComponentPropsWithRef } from 'react';
import { badgeAppearance, type BadgeTone } from './presentation';

type BadgeElement = ({ as?: 'span' } & ComponentPropsWithRef<'span'>)
	| ({ as: 'li' } & ComponentPropsWithRef<'li'>);

export type BadgeProps = BadgeElement & { tone?: BadgeTone };

export function Badge({ tone = 'neutral', className, ...props }: BadgeProps) {
	const attributes = badgeAppearance(tone, className);
	if (props.as === 'li') {
		const { as: _tag, ...item } = props;
		return <li {...item} {...attributes}/>;
	}
	const { as: _tag, ...label } = props;
	return <span {...label} {...attributes}/>;
}
