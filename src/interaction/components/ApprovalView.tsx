import { useId } from 'react';
import type { ReactNode } from 'react';
import type { ChatApproval } from '../context';
import { tr } from '../skills/dialog';
import { uiText } from '../uiText';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import FileChanges from './FileChanges';

function preserveApprovalFocus(card: HTMLElement | null) {
	if (!card) return;
	const app = card.closest('.scribe-app');
	const doc = card.ownerDocument;
	return () => {
		if (!card.contains(doc.activeElement)) return;
		queueMicrotask(() => {
			if (!app?.isConnected || doc.activeElement !== doc.body) return;
			app.querySelector<HTMLTextAreaElement>('textarea.scribe-input')?.focus({ preventScroll: true });
		});
	};
}

export default function ApprovalView({ approval, source }: { approval: ChatApproval | null; source?: ReactNode }) {
	const headingId = useId();
	const warningId = useId();
	if (!approval) return null;
	const text = uiText();
	const shell = approval.kind === 'shell' || approval.kind === 'vault-shell';
	const access = approval.kind === 'access';
	const mcp = approval.kind === 'mcp';
	const webSearch = approval.kind === 'web-search';
	const media = approval.kind === 'media';
	const title = access ? text.chatApprovalAccess : approval.title === '创建文件' ? text.chatApprovalCreate
		: approval.title === '修改文件' ? text.chatApprovalEdit : approval.title;
	return (
		<section className="scribe-approval-view" ref={preserveApprovalFocus} aria-labelledby={headingId} aria-describedby={warningId}>
			<div className="scribe-approval-warning" id={warningId}>
				<Icon name="shield-question" />
				<span>{text.chatApprovalHeading}</span>
				{source}
			</div>
			<div className="scribe-approval-body" role="group" aria-labelledby={headingId} tabIndex={0}>
				<h3 id={headingId}>{title}</h3>
				{approval.intent && <p className="scribe-chat-disclosure" dir="auto">{approval.intent}</p>}
				{shell && <div>{text.chatWorkingFolder}</div>}
				<div className="scribe-chat-path" dir="auto">{approval.target}</div>
				{approval.reason && <p className="scribe-chat-disclosure">{approval.reason}</p>}
				{approval.kind === 'shell' && <p className="scribe-chat-disclosure">{text.chatShellDisclosure}</p>}
				{shell && approval.background && <p className="scribe-chat-disclosure">{text.chatBackgroundApproval}</p>}
				{access && <p className="scribe-chat-disclosure">{text.chatApprovalPathDisclosure}</p>}
				{approval.after !== undefined && (shell || mcp || webSearch || media ? <div>
					<strong>{webSearch ? tr('将发送的搜索词', 'Search query to send')
						: mcp || media ? tr('操作参数', 'Operation parameters') : text.chatCommand}</strong>
					<pre className="scribe-chat-pre" tabIndex={0}>{approval.after}</pre>
				</div> : <FileChanges before={approval.before} after={approval.after} />)}
			</div>
			<div className="scribe-chat-actions scribe-approval-actions">
				<Button size="sm" onClick={() => approval.decide(false)}>{text.chatDeny}</Button>
				<Button size="sm" variant={shell ? 'danger' : 'primary'} onClick={() => approval.decide(true)}>{text.chatApprove}</Button>
			</div>
		</section>
	);
}
