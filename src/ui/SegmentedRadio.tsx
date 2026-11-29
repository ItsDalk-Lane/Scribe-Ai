import { createContext, useContext, useId, type ComponentPropsWithRef, type ReactNode } from 'react';

const GroupName = createContext<string | undefined>(undefined);

export function SegmentedRadioGroup({ name, children, className, ...props }: ComponentPropsWithRef<'fieldset'>) {
	const id = useId();
	return <GroupName.Provider value={name ?? id}>
		<fieldset role="radiogroup" {...props} name={name}
			className={className ? 'scribe-ui-radio-group ' + className : 'scribe-ui-radio-group'}>{children}</fieldset>
	</GroupName.Provider>;
}

export interface SegmentedRadioProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'children' | 'dangerouslySetInnerHTML'> {
	children: ReactNode;
}

export function SegmentedRadio({ children, name, className, ...props }: SegmentedRadioProps) {
	const group = useContext(GroupName);
	return <label className="scribe-ui-radio-label">
		<input {...props} type="radio" name={name ?? group}
			className={className ? 'scribe-ui-radio ' + className : 'scribe-ui-radio'}/>
		<span className="scribe-ui-radio-text">{children}</span>
	</label>;
}
