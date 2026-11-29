import type { ComponentPropsWithRef } from 'react';
import { dialogClass } from './presentation';

export function DialogLayout({ className, ...props }: ComponentPropsWithRef<'div'>) {
	return <div {...props} className={dialogClass('layout', className)}/>;
}

export function DialogHeading({ className, ...props }: ComponentPropsWithRef<'h2'>) {
	return <h2 {...props} className={dialogClass('heading', className)}/>;
}

export function DialogBody({ className, ...props }: ComponentPropsWithRef<'div'>) {
	return <div {...props} className={dialogClass('body', className)}/>;
}

export function DialogActions({ className, ...props }: ComponentPropsWithRef<'div'>) {
	return <div {...props} className={dialogClass('actions', className)}/>;
}
