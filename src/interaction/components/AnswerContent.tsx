import type { App } from 'obsidian';
import { stripGoalReport } from '../chatGoal';
import { stripPlanMarkers } from '../chatPlan';
import ChatMarkdown, { type InteractiveViewMode } from './ChatMarkdown';

export default function AnswerContent({ app, content, media = true, views = false }: {
	app: App;
	content: string;
	media?: boolean;
	views?: InteractiveViewMode;
}) {
	return <ChatMarkdown app={app} media={media} views={views} content={stripPlanMarkers(stripGoalReport(content))} />;
}
