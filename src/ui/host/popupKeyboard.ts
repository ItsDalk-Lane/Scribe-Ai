import type { BaseUIEvent } from '@base-ui/react/types';
import type { KeyboardEvent } from 'react';
import { isImeComposing } from '../../interaction/composerKeyboard';

export function keepComposition(event: BaseUIEvent<KeyboardEvent>) {
	if (isImeComposing(event.nativeEvent)) event.preventBaseUIHandler();
}
