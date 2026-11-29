import { Button, type ButtonProps } from './Button';
import { Icon } from './Icon';

export interface IconButtonProps extends Omit<ButtonProps, 'variant' | 'children' | 'title' | 'dangerouslySetInnerHTML'> {
	icon: string;
	'aria-label': string;
	variant?: 'default' | 'ghost';
}

export function IconButton({ icon, className, size = 'md', ...attributes }: IconButtonProps) {
	const { title: _title, ...props }: ButtonProps = attributes;
	return <Button {...props} size={size}
		className={className ? 'scribe-ui-icon-button ' + className : 'scribe-ui-icon-button'}>
		<Icon name={icon} size={size}/>
	</Button>;
}
