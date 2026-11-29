import type { ComponentPropsWithRef } from 'react';
import { listItemClass } from './presentation';

export type ListItemProps = ({ as?: 'li' } & ComponentPropsWithRef<'li'>)
	| ({ as: 'div' } & ComponentPropsWithRef<'div'>);

export function ListItem({ className, ...props }: ListItemProps) {
	const classes = listItemClass(className);
	if (props.as === 'div') {
		const { as: _tag, ...row } = props;
		return <div role="listitem" {...row} className={classes}/>;
	}
	const { as: _tag, ...row } = props;
	return <li {...row} className={classes}/>;
}
