import type { App } from 'obsidian';
import { subagentUiText } from '../subagentUiText';
import ActivityDisclosure from './ActivityDisclosure';
import ChatMarkdown from './ChatMarkdown';

/** 来稿在聊天里的身份：结果、提问、异常、来信或答复。 */
export interface SubagentNoticeInfo {
	id: string;
	agentId?: string;
	name?: string;
	kind: 'result' | 'question' | 'exception' | 'message' | 'answer';
	review?: 'pending';
}

/** 子助手来稿的折叠行：默认收起，展开看完整原文。 */
export default function SubagentNoticeRow({ app, content, notice, expanded, onToggle }: {
	app: App;
	content: string;
	notice: SubagentNoticeInfo;
	expanded: boolean;
	onToggle: () => void;
}) {
	const text = subagentUiText();
	const label = [text.notice, notice.name, text.noticeKinds[notice.kind],
		notice.review === 'pending' ? text.reviewLabels.pending : undefined]
		.filter(Boolean).join(' · ');
	return <ActivityDisclosure className="scribe-subagent-notice" icon="mail" label={label}
		expanded={expanded} onToggle={onToggle}>
		<div className="scribe-subagent-notice-body"><ChatMarkdown app={app} content={content} /></div>
	</ActivityDisclosure>;
}
