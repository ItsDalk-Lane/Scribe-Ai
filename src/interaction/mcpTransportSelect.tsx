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
	root.render(<Select id={label.htmlFor} aria-labelledby={label.id} className="scribe-mcp-transport-select"
		defaultValue={initial} onValueChange={next => {
			const entry = options.find(([value]) => value === next);
			if (entry) change(entry[0]);
		}}>
		{options.map(([value, label]) => <SelectOption key={value} value={value}>{label}</SelectOption>)}
	</Select>);
	return () => root.unmount();
}
