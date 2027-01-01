import { MAX_GOAL_CRITERIA, maxEvidenceLength, maxNotePaths, reportGoalToolName, validGoalReport } from '../orchestration/chatGoal';
import type { ToolModule } from '../types';
import { defineTool, omitUnsetItemOptions, omitUnsetOptions, textOutput } from './defineTool';

const invalidReport = 'Invalid goal report. Check round ID, evidence, note paths and outstanding items.';

const goalTool = defineTool({
	name: reportGoalToolName,
	description: 'Report verified progress once before ending an automatic goal turn. The runtime checks evidence before marking the goal complete. After success, tell the user the outcome in plain text.',
	isReadOnly: true,
	effects: [],
	inputSchema: {
		type: 'object', additionalProperties: false, required: ['checks', 'remaining'],
		properties: {
			checks: { type: 'array', maxItems: MAX_GOAL_CRITERIA, description: 'Only criteria supported by evidence from this turn.', items: {
				type: 'object', additionalProperties: false, required: ['criterion', 'evidence'],
				properties: {
					criterion: { type: 'integer', minimum: 1, maximum: MAX_GOAL_CRITERIA, description: 'Acceptance criterion ID from this turn.' },
					evidence: { type: 'string', maxLength: maxEvidenceLength, description: 'Specific, verifiable evidence.' },
					notePaths: { type: 'array', maxItems: maxNotePaths, items: { type: 'string' }, description: 'Verified Markdown path in the vault, including .md.' },
				},
			} },
			remaining: { type: 'array', maxItems: MAX_GOAL_CRITERIA, items: { type: 'string', maxLength: maxEvidenceLength }, description: 'Unfinished items. Send an empty array only after verifying all criteria.' },
			blocked: { type: 'string', maxLength: maxEvidenceLength, description: 'Describe the blocker and missing information only if unable to continue.' },
		},
	},
	...textOutput,
	adaptLegacyInput: raw => omitUnsetItemOptions(omitUnsetOptions(raw, ['blocked']), 'checks', ['notePaths']),
	reportUnknownFields: true,
	fieldError: () => invalidReport,
	beforeValidate({ task, goalReport }) {
		if (!task.request.goalRound || !goalReport) throw new Error('Only active chat goals accept progress reports.');
		if (goalReport.recorded()) throw new Error('Progress recorded for this round. Report directly to the user.');
	},
	prepare(report, ctx) {
		const goal = ctx.goalReport!;
		const count = goal.criterionCount;
		if (!validGoalReport(report, count)) throw new Error(invalidReport);
		return { run() {
			if (!ctx.task.request.goalRound || ctx.goalReport !== goal || goal.criterionCount !== count) throw new Error(invalidReport);
			if (goal.recorded()) throw new Error('Progress recorded for this round. Report directly to the user.');
			return 'Goal report recorded. Explain progress directly to the user in ordinary prose.';
		} };
	},
});

export const goalTools: ToolModule = () => [{ ...goalTool }];
