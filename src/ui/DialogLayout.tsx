import type { ComponentPropsWithRef } from 'react';

export function DialogLayout({ className, ...props }: ComponentPropsWithRef<'div'>) {
	return <div {...props} className={className ? 'scribe-ui-dialog-layout ' + className : 'scribe-ui-dialog-layout'}/>;
}

export function DialogHeading({ className, ...props }: ComponentPropsWithRef<'h2'>) {
	return <h2 {...props} className={className ? 'scribe-ui-dialog-heading ' + className : 'scribe-ui-dialog-heading'}/>;
}

export function DialogBody({ className, ...props }: ComponentPropsWithRef<'div'>) {
	return <div {...props} className={className ? 'scribe-ui-dialog-body ' + className : 'scribe-ui-dialog-body'}/>;
}

export function DialogActions({ className, ...props }: ComponentPropsWithRef<'div'>) {
	return <div {...props} className={className ? 'scribe-ui-dialog-actions ' + className : 'scribe-ui-dialog-actions'}/>;
}
