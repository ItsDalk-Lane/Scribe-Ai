[User guide](../README.md) / How-to guides

# Agent tasks, plans, and goals

Open Agent chat and select a text model with tool support. State what the Agent should read, what it should produce, and how you will check it. Send a single task directly, use Plan mode for work that benefits from a review, and use a goal to carry work across several rounds.

For example, the Chinese request “创建 摘要.md。不要修改其他文件。” asks the Agent to create a specific note and leave other files unchanged. Scribe Ai checks the write record for that note. If the model only says it created the note, Scribe Ai can ask it to check once when the task can safely continue. If the record is still missing, chat shows **Completion unverified** alongside the original reply. Check the file and the operation details before trying again. If you declined the write, this check won't prompt you again.

For a table-only reply, try the Chinese instruction “核对资料，只交付表格。” (“Check the material and return only a table.”). Scribe Ai waits for the complete reply before displaying and saving the tables it recognizes. For a single-column table, each row needs a pipe on both ends. If Scribe Ai cannot identify a complete table, it keeps the original reply.

## Review a plan before running it

1. Attach the relevant material. Send `/plan Turn these review notes into an action list`, or enter `/plan` and then describe the work.

   ![① Type /plan in the composer. ② Choose Plan, then describe and send the task. A plan card appears when the Agent submits its proposal.](../../../readme/en/agent-plan-command.png)

2. Expand **Review proposed plan** to inspect the steps, changes, acceptance criteria, and open decisions. Refine the plan in chat, or edit its text.
3. Choose **Execute plan**. **Execute in a fresh context** reduces the prior discussion carried into the execution turn and includes the approved plan.

   ![① Expand the plan and check the notes it will read and the file it will create. ② Click Execute plan to start the execution turn. Operations that require permission still show their own approval cards.](../../../readme/en/agent-plan-confirm.png)

4. Handle tool requests under the execution mode you chose. Check the location and proposed changes before creating or editing a file.
5. Open the output and run `/diff` to inspect recorded changes from the chat.

Plan mode investigates the task and prepares a proposal. Leaving Plan mode returns to regular Agent execution. Executing a plan starts the task under the current mode. Subsequent approvals still apply.

### What to check before execution

| Check | What to look for |
| --- | --- |
| Inputs | Correct notes, versions, folders, and selections. Use full paths to distinguish duplicate titles |
| Scope | Which files the Agent will create or edit, and which text it should preserve |
| Acceptance criteria | Conditions you can verify in the actual output |
| Open decisions | Unknown owners, dates, or release decisions should be left unresolved or answered explicitly |

If a file changed after approval, read its latest version and ask for an updated diff. [Quickstart walkthrough](../start/quickstart.md) · [Permissions and approvals](../reference/permissions.md)

## Track work and review changes

The latest actions stay visible while the Agent works. Each new message folds the preceding actions and reasoning into a summary. When the task ends, expand the process above the reply to see progress updates and action counts. Even if the Agent only replies at the end, you can expand the counts to inspect each call.

Each summary uses the icon of the most frequently called tool in that section. On-demand calls count toward the underlying tool. Tool lookups count separately. A batch extraction counts as one call. Check its details for the number of pages.

The Agent can track steps as pending, active, or complete. When it creates a task list, click its progress above the composer to see each step. The Agent receives updates after tool batches; an empty list is not injected. Resuming keeps the same list and updates, and after context compaction the current list starts over. Confirm the result against the actual files and evidence.

![① Click the task progress above the composer. ② The expanded list shows each step's status. Here the action list has been created and checked, with 1 of 1 tasks complete.](../../../readme/en/agent-task-progress.png)

Use `/review` to inspect a note or changes. Ask for issues in severity order with locations. Use `/diff` to inspect what the chat changed.

## Work toward a goal

1. Send `/goal Review this week's meeting notes and deliver an action list`. Include any critical criteria because work can start immediately.
2. Select **Edit** on the goal card to enter one criterion per line. For example, require a source path per item, mark unknown owners as unconfirmed, and create a Markdown note at the stated path. Saving pauses the goal. Review it and select **Resume**.

   ![① Enter one acceptance criterion per line in the goal editor. ② Click Save. The goal card then shows Paused.](../../../readme/en/agent-goal-edit.png)

3. Check the number of rounds and verified or remaining criteria. If progress stalls or an independent review cannot verify an item, inspect the last round, attach more evidence, or refine the goal.

   ![① Expand the goal card. ② Check the round count and remaining criteria. ③ Add any missing material, then click Resume to continue the goal.](../../../readme/en/agent-goal-paused.png)

A goal can continue when the chat is available and both the previous round’s transcript and goal progress have been saved. Even if the same chat is open in two places, each round runs once. Closing the last view pauses the goal. Select **Resume** when you reopen it. If saving fails, check the last round’s operations and any changed notes before resuming.

Verification can make additional model calls. The goal card and `/goal pause`, `/goal edit`, `/goal resume`, and `/goal clear` control the goal.

[Automation](automation.md) · [Permissions and approvals](../reference/permissions.md) · [Skills and subagents](skills.md) · [Model request traces](../reference/usage.md)
