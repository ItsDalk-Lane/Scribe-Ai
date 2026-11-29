import { createContext, useContext, useId, type ComponentPropsWithRef, type ReactNode } from 'react';
import { segmentedRadioClass } from './presentation';

const GroupName = createContext<string | undefined>(undefined);

export function SegmentedRadioGroup({ name, children, className, ...props }: ComponentPropsWithRef<'fieldset'>) {
	const id = useId();
	return <GroupName.Provider value={name ?? id}>
		<fieldset role="radiogroup" {...props} name={name}
			className={segmentedRadioClass('group', className)}>{children}</fieldset>
	</GroupName.Provider>;
}

export interface SegmentedRadioProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'children' | 'dangerouslySetInnerHTML'> {
	children: ReactNode;
}

export function SegmentedRadio({ children, name, className, ...props }: SegmentedRadioProps) {
	const group = useContext(GroupName);
	return <label className={segmentedRadioClass('label')}>
		<input {...props} type="radio" name={name ?? group}
			className={segmentedRadioClass('input', className)}/>
		<span className={segmentedRadioClass('text')}>{children}</span>
	</label>;
}
