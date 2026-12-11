[User guide](../README.md) / How-to guides

# Skills and subagents

A skill packages instructions you can reuse, with optional templates or supporting files. A subagent is an assistant that can work on a delegated part of a task using its own model calls and tools.

## Add and use a skill

1. Open **Settings → Scribe Ai → Skills**. Open a skill to check its instructions, origin, and supporting files.
2. Choose **Add skill**. **Local import** accepts a folder with `SKILL.md`, a ZIP archive, or a Markdown file. **System search** finds skills from other tools and imports copies. You can also restore available built-in skills.
3. Review the import preview, including name conflicts, dependencies, and bundled files. Confirm the import and enable the skill.
4. In Agent chat, use `/skills` to browse skills or type `$` to choose one that supports manual invocation. An enabled skill that supports discovery can also be selected by the Agent.
5. To capture a recurring workflow, use **Add skill → Create with Agent** with the built-in `skill-creator` available. Review the draft before installing it.

The Skills settings let you configure shared folders and limit the size of the catalog sent to models. If you cannot find a skill, check its scope, location, enabled state, and loading errors. A new project chat can start with selected [project skills](projects.md).

### Create an interactive view

Enable the built-in `visualize` skill, attach data in the main Agent chat, and ask for a chart. For example, “Plot the four weekly totals in this note as a line chart and show the week and value on hover.” Approve any required write and view or enlarge the chart in chat.

## Delegate independent work

| Delegation mode | Behavior |
| --- | --- |
| Automatic | The main Agent can delegate tasks when appropriate |
| Only when requested | Ask for delegation explicitly or select a role with `/agents` |
| Off | Disables delegation |

Go to **Settings → Scribe Ai → Subagents** to set the mode, concurrency, and delegation depth. Create a role with a name, description, instructions, and optionally a model and read-only restriction. The built-in `explorer` role can gather evidence without writing. The `worker` role suits a bounded task that may include edits. If supported, automatic delegation can select a less expensive enabled model at the same endpoint for read-only work.

> Ask one read-only subagent to check the owners and another to check deadlines. Each should quote its evidence. Combine their findings and keep both values when they conflict.

Open the subtask area in the main chat to view activity, read reports, or add instructions. Use **Manage background assistants** in the command palette to find work that needs attention. When delegating edits in parallel, assign separate files or explicitly bounded changes.

[Agent tasks, plans, and goals](agent.md) · [Permissions and approvals](../reference/permissions.md) · [Model request traces](../reference/usage.md)
