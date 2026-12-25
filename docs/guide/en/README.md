# Scribe Ai user guide

Use Scribe Ai to connect AI models to Obsidian desktop. Ask questions about a note, or give the Agent a task that involves finding sources, drafting a plan, or making approved changes. An Agent can call tools and use their results to carry a task forward.

This guide tracks the **development branch**. Its manifest still says **1.2.5**, but the published build with that number has fewer features. Check [your installation and the version differences](start/install.md). The plugin follows Obsidian’s language. Switch guide languages at the top.

## Get started

| What you want to do | Guide |
| --- | --- |
| Install, enable, update, or install manually | [Install and update](start/install.md) |
| Open your first note conversation and run an Agent task | [Quickstart](start/quickstart.md) |
| Connect a provider or local server and test a model | [Models and providers](start/models.md) |

## How-to guides

| Topic | What you will find |
| --- | --- |
| [Chats and history](workflows/chats.md) | Regular chat, Agent chat, side chat, queues, history, and export |
| [References and attachments](workflows/attachments.md) | Notes and selections, paths and line numbers, images, PDF, Office documents, and video |
| [Workspaces](workflows/projects.md) | Local folders, instructions and the local knowledge base |
| [Novel studio](workflows/novel.md) | Create a book, organize chapters and story details, review AI suggestions, export and back up |
| [Long-term memory V2](workflows/memory-v2.md) | Scopes, pinned text, chat originals, deep recall, model permissions and legacy memory imports |
| [Legacy long-term memory](workflows/memory.md) | Archived guide for identifying older files and settings |
| [Agent tasks, plans, and goals](workflows/agent.md) | Review changes, approve a plan, track a checklist, and verify a goal |
| [Editor, quick actions, and annotations](workflows/editor.md) | Work on selected text, use completion, and create comments or remarks |
| [Skills and subagents](workflows/skills.md) | Add and use skills, define roles, and monitor background assistants |
| [Web search, browser, and MCP](workflows/integrations.md) | Configure search and connect tools that work with other services |
| [Generate images, video, and speech](workflows/media.md) | Choose media models, review output, and save generated files |
| [Automation](workflows/automation.md) | Schedule tasks, use idle time, set up lifecycle hooks, and review runs and note summaries |
| [Worked examples](workflows/recipes.md) | Sample notes, ready-to-use prompts, expected results, and checks |

## Reference and troubleshooting

| Topic | What you will find |
| --- | --- |
| [Permissions and approvals](reference/permissions.md) | Execution modes, the approval card, shell access, and backups |
| [Data and outgoing requests](reference/data.md) | Where data lives, where it goes, credentials, logs, and migration |
| [Usage and model request traces](reference/usage.md) | Tokens, cache hit rates, and request details by session or call |
| [Settings and commands](reference/commands.md) | All eight settings tabs and seventeen slash commands |
| [Troubleshooting](reference/troubleshooting.md) | Missing models, incomplete answers, blocked tools, and schedules that do not run |

## Pick a task

- **Turn meeting notes into a checklist.** Start with the note in regular chat. Move to Agent chat to create the checklist after reviewing its plan. [Quickstart](start/quickstart.md) · [Agent plans](workflows/agent.md)
- **Check dates across several sources.** Attach the files in one conversation. Ask for an exact quote and location for each date, then compare the results. [References and attachments](workflows/attachments.md)
- **Organize one project repeatedly.** Select its working directory when starting an Agent chat. Create an automation for recurring work. [Workspaces](workflows/projects.md) · [Automation](workflows/automation.md)

[Project repository](../../../README.md) · [Release notes](https://github.com/ItsDalk-Lane/Scribe-Ai/releases)
