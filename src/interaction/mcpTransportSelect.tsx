import type { Modal } from 'obsidian';
import type { McpTransport } from '../tools/external/mcpConfig';
import { Select, SelectOption } from '../ui/Select';
import { createModalContentRoot } from '../ui/host/createModalContentRoot';
import { tr } from './skills/dialog';

export function mountMcpTransportSelect(modal: Modal, host: HTMLElement, label: HTMLLabelElement,
	initial: McpTransport, change: (transport: McpTransport) => void): () => void {
	const options = [
		['stdio', tr('本地命令（STDIO）', 'Local command (STDIO)')],
		['http', tr('流式 HTTP（远程连接推荐）', 'Streamable HTTP (recommended for remote servers)')],
		['sse', tr('服务器推送（旧版 SSE）', 'Server-sent events (legacy SSE)')],
	] as const;
	const root = createModalContentRoot(modal, modal.app.keymap, host);
	let selected = initial;
	let openingMouseY: number | undefined;
	const clearOpeningPress = () => { openingMouseY = undefined; };
	root.render(<Select id={label.htmlFor} aria-labelledby={label.id} className="scribe-mcp-transport-select dropdown"
		popupClassName="scribe-mcp-transport-popup" matchAnchorWidth alignOffset={-12}
		onPointerDownCapture={event => {
			openingMouseY = event.pointerType === 'mouse' && event.button === 0 && event.currentTarget.getAttribute('aria-expanded') === 'false'
				? event.clientY : undefined;
		}}
		onPointerUp={clearOpeningPress} onPointerCancel={clearOpeningPress} onKeyDown={clearOpeningPress}
		sideOffset={({ side, anchor }) => {
			const rise = 6 + 24 * options.findIndex(([value]) => value === selected);
			// Overlap the selected row without enabling Base UI's scroll-locking alignment mode.
			const overlaps = host.getBoundingClientRect().top - rise >= modal.contentEl.getBoundingClientRect().top;
			return side === 'bottom' && overlaps ? -anchor.height - rise : 0;
		}}
		defaultValue={initial} onValueChange={next => {
			const entry = options.find(([value]) => value === next);
			if (entry) {
				selected = entry[0];
				change(selected);
			}
		}}>
		{options.map(([value, label]) => <SelectOption key={value} value={value} leadingIndicator
			onPointerDown={clearOpeningPress} onMouseUp={event => {
				// Match Base UI's 8px vertical drag threshold even after the opening delay has elapsed.
				if (openingMouseY !== undefined && Math.abs(event.clientY - openingMouseY) < 8) event.preventBaseUIHandler();
				clearOpeningPress();
			}}>{label}</SelectOption>)}
	</Select>);
	return () => root.unmount();
}
