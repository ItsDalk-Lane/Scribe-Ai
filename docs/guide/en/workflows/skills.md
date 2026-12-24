[User guide](../README.md) / How-to guides

# Skills and subagents

A skill packages instructions you can reuse, with optional templates or supporting files. A subagent is an assistant that can work on a delegated part of a task using its own model calls and tools.

## Add and use a skill

1. Open **Settings → Scribe Ai → Skills**. Open a skill to check its instructions, origin, and supporting files.
2. Choose **Add skill**. **Local import** accepts a folder with `SKILL.md`, a ZIP archive, or a Markdown file. **System search** finds skills from other tools and imports copies. You can also restore available built-in skills.

   ![① Open Skills in the Scribe Ai settings. ② Click Add skill. ③ Choose Local import to open the dialog where you can select or drop a skill package.](../../../readme/en/skills-add-menu.png)

3. Review the import preview, including name conflicts, dependencies, and bundled files. Confirm the import and enable the skill.

   ![① Expand Included files to review the skill instructions and template. ② Click Import to add the skill to the list.](../../../readme/en/skills-import-preview.png)

   ![① Find the imported release-checklist skill. ② Check its toggle. Once enabled, the skill can be selected in eligible chats.](../../../readme/en/skills-library-enabled.png)

4. In Agent chat, use `/skills` to browse skills, or type `$` followed by part of the skill name to narrow the list. Select the skill, then describe the task. An enabled skill that supports discovery can also be selected by the Agent.

   ![① Type $release to search for the example skill. ② Select release-checklist to add it to this message.](../../../readme/en/skills-mention-picker.png)

   ![① The skill appears as a label in the composer. Write your task after it. The selected skill is included when you send the message.](../../../readme/en/skills-mention-selected.png)

5. To capture a recurring workflow, use **Add skill → Create with Agent** with the built-in `skill-creator` available. Review the draft before installing it.

The Skills settings let you configure shared folders and limit the size of the catalog sent to models. If you cannot find a skill, check its scope, location, enabled state, and loading errors.


The opening prompt fixes only vault-wide stable skills. Skills scoped to the active note, referenced files or path patterns are delivered near the related task and rechecked as scope changes, so switching notes does not rewrite the first message. The catalog is delivered in stable batches bounded by entry count and bytes; when the budget is exceeded (or a single line is too large), only the allowed part is sent and the turn notice states how many currently authorized skills were actually not delivered (valid replayed entries are not recounted just because the budget was tightened). Adding or removing skills, compaction and restarts do not duplicate entries or drop whole blocks. The notice recommends listing skills directly only when that tool is actually declared and allowed this turn, and suggests searching first only when the skill list can be reached that way. If you cannot find a skill, check its scope, location, enabled state, and loading errors.

### Create an interactive view

Enable the built-in `visualize` skill, attach data in the main Agent chat, and ask for a chart. For example, “Plot the four weekly totals in this note as a line chart and show the week and value on hover.” Approve any required write and view or enlarge the chart in chat.

## Delegate independent work

| Delegation mode | Behavior |
| --- | --- |
| Automatic | The main Agent can delegate tasks when appropriate |
| Only when requested | Ask for delegation explicitly or select a role with `/agents` |
| Off | Disables delegation |

Go to **Settings → Scribe Ai → Subagents** to set the mode, concurrency, and delegation depth. Create a role with a name, description, instructions, and optionally a model and read-only restriction. The built-in `explorer` role can gather evidence without writing. The `worker` role suits a bounded task that may include edits. If supported, automatic delegation can select a less expensive enabled model at the same endpoint for read-only work.

![① Open the Subagents settings. ② Choose Only when requested to delegate when you specify a role or ask for help. ③ Click Add role to open the role editor.](../../../readme/en/subagents-settings.png)

> Ask one read-only subagent to check the owners and another to check deadlines. Each should quote its evidence. Combine their findings and keep both values when they conflict.

1. Run `/agents` in Agent chat to list the roles. Select `explorer`, describe which note to check and what evidence to return, then send the task.

   ![① Select explorer from the /agents list. The selected role is added to the task you are composing.](../../../readme/en/subagents-role-picker.png)

2. Click the subtask status above the composer to see which assistants are running, waiting, or done. Choose a task to open its conversation.

   ![① Click the subtask status above the composer. ② The list shows Owner check as done. Click it to open the subagent conversation.](../../../readme/en/subagents-task-status.png)

3. Read the report in the subagent conversation, check its source, and provide further instructions if needed.

   ![① The report in the subagent conversation shows the owner, source note, and line number.](../../../readme/en/subagents-task-report.png)

Use **Manage background assistants** in the command palette to find work that needs attention. When delegating edits in parallel, assign separate files or explicitly bounded changes.

[Agent tasks, plans, and goals](agent.md) · [Permissions and approvals](../reference/permissions.md) · [Model request traces](../reference/usage.md)
