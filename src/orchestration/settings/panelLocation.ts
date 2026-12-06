import type { ChatLocation } from '../../types';

export type PanelLocation = ChatLocation | 'modal';

export function normalizePanelLocation(value: unknown): PanelLocation {
	return value === 'left-sidebar' || value === 'editor-tab' || value === 'modal' ? value : 'right-sidebar';
}
