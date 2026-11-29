import type { ComponentPropsWithRef } from 'react';

type BadgeElement = ({ as?: 'span' } & ComponentPropsWithRef<'span'>)
	| ({ as: 'li' } & ComponentPropsWithRef<'li'>);

export type BadgeProps = BadgeElement & { tone?: 'neutral' | 'active' | 'done' | 'stopped' | 'error' };

export function Badge({ tone = 'neutral', className, ...props }: BadgeProps) {
	const classes = className ? 'scribe-ui-badge ' + className : 'scribe-ui-badge';
	if (props.as === 'li') {
		const { as: _tag, ...item } = props;
		return <li {...item} data-tone={tone} className={classes}/>;
	}
	const { as: _tag, ...label } = props;
	return <span {...label} data-tone={tone} className={classes}/>;
}
