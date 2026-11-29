import type { ComponentPropsWithRef } from 'react';
import { Input, type InputProps } from './Input';
import { Popover, type PopoverProps } from './Popover';

type SuggestionSearchProps = Omit<InputProps, 'role' | 'aria-autocomplete' | 'aria-expanded' | 'aria-controls' | 'aria-activedescendant'> & {
	'aria-label': string;
	optionsId: string;
	activeId?: string;
};

export function SuggestionSearch({ optionsId, activeId, ...props }: SuggestionSearchProps) {
	return <Input {...props} role="combobox" aria-autocomplete="list" aria-expanded={true}
		aria-controls={optionsId} aria-activedescendant={activeId} />;
}

type SuggestionListProps = Omit<ComponentPropsWithRef<'div'>, 'role' | 'aria-label' | 'aria-labelledby'> & {
	id: string;
	labelId: string;
	'aria-label': string;
	group?: boolean;
};

export function SuggestionList({ labelId, 'aria-label': label, group, children, ...props }: SuggestionListProps) {
	return <div {...props} role={group ? 'group' : 'listbox'} aria-labelledby={labelId}>
		<span id={labelId} hidden children={label} />
		{children}
	</div>;
}

type SuggestionPopoverProps = Omit<PopoverProps, 'role' | 'aria-label' | 'aria-labelledby' | 'manageFocus' | 'tabIndex'> & {
	id: string;
	labelId: string;
	dialog?: boolean;
};

export function SuggestionPopover({ labelId, dialog, ...props }: SuggestionPopoverProps) {
	return <Popover {...props} manageFocus={false} role={dialog ? 'dialog' : 'listbox'}
		aria-labelledby={labelId} tabIndex={dialog ? -1 : undefined} />;
}
