[User guide](../README.md) / Reference and troubleshooting

# Settings and commands

## Settings tabs

Open **Obsidian Settings → Scribe Ai**.

![① Select Scribe Ai in the Obsidian settings sidebar. ② Open Services. ③ Choose Document analysis to see the PDF model and file parsing settings.](../../../readme/en/commands-settings-tabs.png)

| Tab | Settings |
| --- | --- |
| General | Placement of chat and panels, confirmation for deletion and archiving, smooth caret, media output folders, and Windows shell choice |
| Personalization | Vault instructions, trusted folder instructions, long-term memory switch, and entries to open the memory center and long-term memory settings |
| Models | Providers, credentials, protocols, embedding options and testing, model capabilities, and context limits |
| Services | Media, document analysis, web search, local knowledge base, history search, completion, quick actions, and annotations |
| Skills | View, enable, create, or import skills, shared directories, and skill catalog limits |
| Subagents | Delegation modes, lower-cost read-only routing, concurrency, depth, and roles |
| MCP | Add, import, or export servers, enable individual tools, and control how definitions are loaded |
| Advanced | Built-in model installation and removal, model proxy, command permissions, app data and logs, retention, tool concurrency, caching, and plugin version |

## Slash commands

Type `/` at the start of the composer to see the commands available there. Some entries depend on your model, history, active task, and queue.

![① Type / at the start of the composer. ② The menu lists commands and what they do. Type more to filter it. Select a command to open its panel or enter its input mode.](../../../readme/en/commands-slash-menu.png)

| Command | What it does | Chats |
| --- | --- | --- |
| `/plan [task]` | Switch to Plan mode, optionally sending the task | Agent |
| `/goal [objective]` | Start a goal, or use `edit`, `pause`, `resume`, and `clear` | Agent |
| `/review [instruction]` | Review a note or recorded changes | Agent |
| `/knowledge [question]` | Search the authorized local knowledge base and answer with sources. Supports `deep` retrieval. Aliases `/kb`, `/知识库`, and `/知識庫` | Agent and regular |
| `/diff` | View recorded file changes | Agent |
| `/approve` | Inspect a blocked operation and allow one eligible retry | Agent |
| `/skills` | Browse and select skills | Agent and Agent side chat |
| `/mcp` | Browse or select MCP services. Regular chat uses eligible read-only tools | Agent, regular, and Agent side chat |
| `/agents` | Choose a subagent role. Alias `/subagents` | Agent |
| `/side [question]` | Open a side chat. Alias `/btw` | Agent and regular |
| `/compact` | Summarize earlier history for future requests | Agent and regular |
| `/recap` | Summarize the conversation's progress | Agent and regular |
| `/export [vault path]` | Save the conversation as Markdown | Agent, regular, and their side chats |
| `/presets` | Create, edit, or run up to ten reusable prompts and commands | Agent and regular |
| `/warnings` | View recent errors and warnings | Agent, regular, and their side chats |
| `/config` | Open plugin settings | Agent and regular |
| `/clear [title]` | Start a new chat with an optional title | Agent and regular |

For example, use `/export Research/Interview Notes.md`. Create the parent folder first. Choose another filename if it already exists. For example, enter `/knowledge deep termination clauses` to search the knowledge base. A manual command runs its lookup once before the first model request, returns the tool message first, and then lets the model answer from verified excerpts.

## Obsidian command palette and ribbon

Search the command palette for **Scribe Ai** to find **Open agent chat**, **Manage background assistants**, **View annotations whose note is missing**, **Open memory center**, and **Open long-term memory settings**. You can bind shortcuts in Obsidian's **Hotkeys** settings.

![① Open the Obsidian command palette and search for Scribe Ai. ② Select Manage background assistants to see subtasks that need attention.](../../../readme/en/commands-command-palette.png)

![① The Manage background assistants window lists subtasks that need attention. ② This message appears when there are none.](../../../readme/en/commands-background-assistants.png)

The ribbon also opens annotations, usage, Automation, and plugin settings. The note header opens regular chat and note chat history.

[Chats and history](../workflows/chats.md) · [Troubleshooting](troubleshooting.md)
