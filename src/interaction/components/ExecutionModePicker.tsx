import { workspaceWording } from '../../orchestration/context/workspacePrompt';
import { useRef } from 'react';
import type { RefObject } from 'react';
import type { ExecutionMode } from '../../types';
import { IconButton } from '../../ui/IconButton';
import { Select, SelectOption } from '../../ui/Select';
import { uiText } from '../uiText';

interface Props {
	value: ExecutionMode;
	disabled: boolean;
	description?: string;
	genericWorkspace?: boolean;
	triggerRef?: RefObject<HTMLButtonElement | null>;
	onChange: (mode: ExecutionMode, trigger: HTMLButtonElement) => void;
}

export default function ExecutionModePicker({ value, disabled, description, genericWorkspace, triggerRef, onChange }: Props) {
	const text = uiText();
	const modes = {
		ask: { label: text.chatModeAsk, description: text.chatModeAskDescription, icon: 'shield-question' },
		'auto-review': { label: text.chatModeAutoReview, description: genericWorkspace ? workspaceWording(text.chatModeAutoReviewDescription) : text.chatModeAutoReviewDescription, icon: 'shield-check' },
		'full-access': { label: text.chatModeFullAccess, description: text.chatModeFullAccessDescription, icon: 'shield-alert' },
	} satisfies Record<ExecutionMode, { label: string; description: string; icon: string }>;
	const current = modes[value];
	const options = Object.keys(modes) as ExecutionMode[];
	const localTrigger = useRef<HTMLButtonElement>(null);
	const trigger = triggerRef ?? localTrigger;

	return <Select value={value} disabled={disabled} side="top" sideOffset={4}
		popupLabel={text.chatExecutionMode} popupClassName="scribe-execution-menu" loopFocus openOnArrowKeyDown={false}
		trigger={<IconButton ref={trigger} variant="ghost" icon={current.icon} className="scribe-compose-execution"
			data-full-access={value === 'full-access' || undefined}
			aria-label={`${text.chatExecutionMode} · ${current.label}`} title={`${current.label} · ${description ?? current.description}`}/>}
		onItemSelect={next => {
			const mode = options.find(mode => mode === next && mode !== value);
			const button = trigger.current;
			if (!mode || disabled || !button?.isConnected) return;
			button.focus({ preventScroll: true });
			onChange(mode, button);
		}}>
		{options.map(mode => {
			const item = modes[mode];
			return <SelectOption key={mode} value={mode} icon={item.icon} description={item.description}>{item.label}</SelectOption>;
		})}
	</Select>;
}
