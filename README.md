# Scribe Ai

Run AI tasks in Obsidian with your configured model.

## Network access, data and permissions

Scribe Ai is a free desktop plugin licensed under AGPL-3.0. Cloud model, media generation, speech, web search, and MCP services you choose may require your own account or API key and may charge fees or consume a quota. Their terms and rates apply to your requests, including extra model calls for features such as summaries, automatic approval reviews, and video analysis. See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).

### Network connections and data sent

- **Models.** The model endpoint you select can receive your task, relevant chat history, note paths and contents, attachments, vault rules, skills, enabled memory, and tool results used in the task. Summaries, goal verification, and delegated tasks can make additional model requests using the relevant context. Automatic tool approval can send your task and the proposed operation for review. For edits to existing notes, the preview sent for review contains the changed lines and their positions. A separately configured video model receives the current question and the selected video or its URL.
- **Model catalogs.** **Fetch models** queries the connection in the provider editor, its official catalog, and compatible public sources. When a task needs model metadata, Scribe can look up that task's selected connection. Account credentials are scoped to the configured provider's catalog. Catalog requests carry no chat or note content.
- **Web search and media.** Obsidian's note search runs locally. With web search enabled, the chosen service receives the query. Its results can go to your chat model. Opening remote media or attaching a supported remote image can contact its host. The configured model can receive media you attach or obtain through an authorized tool.
- **Media generation, editing and speech.** The selected service receives the prompt or speech text, the model parameters, and any approved source file or source link for that operation. Video status requests use the original connection. Scribe may contact a download host returned by the service to retrieve the output. It sends that host no linked key. The chat model receives tool results such as the saved file path or transcript. In **Approve for me**, the selected chat model also receives the proposed operation, including prompt or speech text and any listed asset paths or links.
- **MCP and skills.** Enabled MCP servers can connect at startup. Tool arguments, which may include note content or file paths, go to the configured remote server or local program. Results can be saved in the chat and sent to the model. Scribe contacts GitHub when you request the public skill catalog or fetch a skill from a public repository for review and import.

Chat history, usage and diagnostic records, and optional long-term memory are saved locally in the vault's `.scribe-ai` directory. Linked credentials and a randomly generated local profile identifier are stored in Obsidian Secret Storage. Scribe does not use the computer name or username to identify the profile.

### Vault and command access

- **Vault and external files.** The first two modes start with the current vault and protect Obsidian configuration and private plugin data. An explicitly requested external path follows the selected mode. Use **Add a path outside the vault** to attach a file or folder to the current task.
- **Commands.** The first two modes can run routine macOS Bash commands offline in a read-only vault sandbox. Write access or execution outside that sandbox needs approval under the selected mode. Starting a local MCP program still requires approval for the device and configuration. Scribe passes the environment needed to launch it, plus variables you select in the server settings.
- **Full access.** File tools can access files your OS account can reach. Bash and PowerShell run directly without a sandbox. The mode selector explains the scope before enabling it. Long-term memory and writing-rule tools keep their own approvals.
- **Clipboard.** Scribe accesses the clipboard when you paste an attachment or select a copy action. Sign-in displays the device code for you to copy manually.

## Agent tasks

Open **Scribe Ai** and submit a task. The agent starts in the current vault. Under **Add a path outside the vault**, choose a file or folder in the system picker to grant read access for the current task. Add it again for a new task. Unshared external paths specified in a file tool call follow the selected execution mode.

Sent messages fit their content and wrap at two thirds of the chat column. Hover over a message or use the keyboard to focus its controls underneath. Touch screens show these controls by default.

Saved text selections in older conversations remain available for local review.

When a model needs a decision in an interactive chat, including side chat, plan drafting, and an active goal, a question card takes the place of the composer until you answer or ignore it. Select one option or type your own answer, then choose **Continue**. You can skip a question with **Continue**, or choose **Ignore** to discard all answers. The same turn resumes and the composer draft returns. In a saved chat, expand the question’s tool activity to see the answers. Closing the chat or stopping the turn dismisses the unanswered card. This interaction uses your current chat model and does not require approval. See [the question card behavior](docs/ask-question-card.md).

In **Settings → Scribe Ai → Personalization**, select **Edit** next to **AGENTS.md** under **Custom instructions**. Select **Save** to write your instructions to the vault’s root `AGENTS.md`. When leaving with unsaved edits, choose whether to save, discard, or keep editing. Give Scribe your writing conventions, workflow, save locations, or folders to leave alone. Instructions apply on the next task within its existing permissions. Clear the editor and save to stop applying them.

**Trust folder instructions** is off by default. After checking the source of a vault’s instructions, enable it to let Scribe send the `AGENTS.md` files in relevant folders to your current model as the task reaches them. Scribe’s note editing tools pause the first write in a folder until the model receives its rules. Legacy folder settings remain available under `writingRulesBackup` in `.scribe-ai/settings.json`.

**Long-term memory** is off by default. Enable it to share a short topic index with the current model and let it read stored preferences and decisions when needed. The agent requests your approval before saving, updating, or deleting a memory, including in Full access. Open **Saved memories → Manage** to read, edit, or delete entries. Memories are local to this user, device, and vault and stored under `.scribe-ai/memory`. They are ordinary local files, so keep credentials out of memory and account for the files in your backups. Turning off the feature stops sending memory entries. Content already quoted in chat follows the chat’s own history and deletion controls.

After upgrading from 1.0.2, Scribe uses a random local identifier. It resets the chat approval mode, trusted folder instructions, memory and cross-chat search permissions on first launch. Your saved conversations and memory files are kept. To recover memories, open **Saved memories → Manage → Import**, then decide whether to re-enable memory. Local MCP programs also require approval again.


Scribe saves chats, settings, command presets, and skills in the vault's hidden `.scribe-ai` folder. Full tool outputs are kept in its `cache` subfolder and expire according to your cleanup setting. The plugin's `data.json` records the storage version. On upgrade, Scribe copies and checks the records. Before removing the legacy files on the next successful load, it verifies the records can still be read at the new location and accounts for edits and deletions made through the plugin. Obsidian Sync excludes `.scribe-ai`; include the folder in your own backups if you want to restore it on another device.

Reopening Obsidian restores your last chat, including any partial reply saved when you stopped or closed the chat view. Send a follow-up to pick up from it, or select **Review before resuming** to inspect the saved task's outgoing content and destination before continuing it.

For multi-step work, the agent can create a checklist shared with its subagents. Select the progress count above the chat input to see the steps. The active step has a moving indicator, and completed steps have a green check and a strikethrough. Stopping a run marks its active step as stopped and leaves the other steps in place. An agent can claim the stopped step when work resumes. The checklist is saved with the conversation. In Plan mode, the agent can draft steps and their dependencies. Select **Execute plan** to allow work on those steps.

Select **+** above the chat to open another conversation. Each tab keeps its own draft, queue, model, and running task. If a saved chat or side chat loses its selected model, it uses the current default for new messages. A queued message keeps its original destination. If that destination changes or an older entry has no saved destination, select **Continue queue** and confirm the recipient. Moving a queued message to a running task or a side chat requires the same saved destination. If no default is available, select a model before sending. Right-click a tab to rename or close it. A task keeps running after you close its tab. On the start screen, hover over a row in **Recent chats** to rename or delete it. Inside a conversation, hover over a mark on the right edge of the chat to see its title, update time, and latest exchange. Select the mark to reopen the chat. The preview also lets you rename or delete it. In a narrow pane, select **Chat history** at the lower right.

Select **Send into current task** on a queued message to steer the running agent. Tools that have already started can finish. Scribe skips the remaining calls from that batch, records which ones were skipped, and lets the model choose the next action using your instruction. The message leaves the queue after successful delivery. Other queued messages keep their place. Queued messages always appear one per row. Drag the handle on the left, or open its menu, to change the order; Scribe sends them in that order, including after you reopen the chat.

When you send a task, the current chat history, instructions, file references, and tool results it uses can be sent to the selected model provider. Select **Stop** to cancel pending work. Tools from a previous task only run again when a new task requests them and any required approval is granted.

Select **Add context**, or type `@` at the start of the input or after a space and keep typing in the draft. Recent chats are listed directly in the menu. Select one by title, search vault files by name or path, or browse recent files and top-level folders. Searching with an existing folder path limits suggestions to that folder. Selecting an inline result replaces the search text with a reference in the draft. The main chat also lets you reference a path outside the vault. A long chat reference includes the most recent messages and marks where earlier text was omitted.

When a chat approaches the model's context limit, Scribe first reduces older, longer tool results in the outgoing request and preserves references for reading them again where available. If a long main chat still needs to trim earlier activity, Scribe can send excerpts of conversations and relevant tool results to the selected model for a summary. Older chat summaries keep decisions, note sources, and outstanding tasks. A long task can also receive a handoff summary covering verified notes, completed actions, and remaining work. Both summaries are saved locally with the chat. Resuming a task can reuse its saved handoff. The original chat remains available. Open the context details next to the input to see the most recent compression and its result.

Open a task's usage details to see the combined figures for chat, tool approval reviews, goal verification, and summaries. **Conversation activity** above the input box shows measured output speed in tokens per second (TPS). Open **Conversation usage** for usage details. An interrupted request and its retry each count once. Both usage views show only the available metrics and their values. When Scribe sends a request, it estimates the prompt token count from the context sent to the model. Images and videos use a fixed estimate per attachment. Each counter the provider reports replaces the estimate or earlier value for that field on the same request. Until the final output count arrives, Scribe adds an estimate for output received after the latest reported count, including an initial count of zero. If the provider has given no output count, the estimate covers all output received for that request. Cache read and write counts come from the provider. The cache hit rate includes requests whose provider figures establish both prompt tokens and cache reads. Reusing a saved summary adds no new summary request.

Use the execution mode selector next to **Add context** in the main chat. New chats and tabs inherit the previous chat's mode. Saved conversations keep their own mode when reopened. If the previous mode is missing or invalid, the default is **Ask for approval**. Stop the current task and clear or finish queued messages before changing modes.

| Mode | Ordinary vault reads | Unshared external reads | Ordinary vault and external writes | Commands needing broader access |
| --- | --- | --- | --- | --- |
| **Ask for approval** | Direct | Direct | You approve | You approve |
| **Approve for me** | Direct | Model review | Model review | Model review |
| **Full access** | Direct | Direct | Direct, with backup checks for existing protected files | Direct, no sandbox |

Explicitly shared external reads remain available for the current task. In the first two modes, file tools check both the requested and resolved paths and block links that cross the vault boundary. On macOS, routine Bash commands in the first two modes can run directly in the offline read-only sandbox. A command that needs to write ordinary vault files can request a writable offline sandbox. Broader commands run with your computer account’s permissions after approval. Procedures with their own approvals, including changing trusted writing rules or long-term memory, keep those approvals.

Approval cards replace the composer area and appear one at a time in the order requests arrive, including requests from background conversations and subagents. A card can allow the operation once, always allow the same complete command in this project, allow and switch this chat to an automatic mode, decline, or decline with a note that tells the model what to do next. Always-allowed commands match the exact command text and working folder, are stored on this device for this vault, and can be cleared under **Settings → Scribe Ai → Advanced → Command permissions**. Choosing a mode from a card applies to this chat and to new chats; switching to **Full access** still shows its warning and requires confirmation.

In **Full access**, file tools can also reach `.scribe-ai/` and the vault’s Obsidian configuration directory. Editing an existing file still requires a current read, overwriting requires the complete current text, and files with multiple hard links cannot be changed by file tools. Before an existing external, configuration or private plugin file can be edited or deleted, **BackupFile** must save an exact content copy under `.scribe-ai/backups/`. Scribe Ai verifies that the backup still exists and matches the version being changed. The **File backups** button above the chat input shows the number of backups in that conversation, including after reopening it. Select the button to see the backup list. Hover over a file name to see the original and backup paths, or select the file to open its backup folder. Backups remain in the vault until manually removed. Unsandboxed commands can change files independently of the file-tool checks.

An **Approve for me** review sends the task and proposed operation separately to the selected model and counts toward model usage. An existing-file edit preview includes the changed lines and their positions.

Bash and PowerShell commands can move to the background after 10 seconds of foreground execution. If the command is still running and a slot is available, the chat receives a task ID and continues. The same process and collected output carry over, but the foreground wait deadline stops applying: background commands have no runtime limit and run until they finish or are stopped. Ask for background execution explicitly to receive an ID as soon as the command is approved and starts. A command that does not move to the background is stopped by its foreground timeout (2 minutes by default, up to 10 minutes). Scribe Ai allows up to 8 background commands at once.

While a job runs, its in-memory output window is bounded to 256 KiB shared by stdout and stderr. After settlement the window keeps 16 KiB shared by both streams, plus output the model has not read yet. Complete output up to 64 MiB per stream is written to private files in this vault’s `.scribe-ai/cache` folder, and the job output tool reports those paths. The expanded task view reads the in-memory window, so it can show an output-dropped notice instead of the full stream. These files follow the configured retention period: one best-effort sweep at plugin start removes regular files older than the configured period (30 days by default) and prunes empty spill directories; set the period to 0 in **Advanced** to disable cleanup. Leaving a job list or unloading the plugin does not delete them. Roots that are not private and owned by the current user are left untouched. Changes apply at the next plugin start. Model-facing single tool results use DSH's 12,500 estimated-token budget: oversized text keeps ordered head and tail previews, the full result is stored in the same private cache, and the result includes that path for a later read or grep. The Read tool keeps its own paging limits. The same configurable startup sweep handles these result files.

Open the background-task control in the toolbar above the chat input to see running and finished commands, expand their output, stop a running command, or clear finished rows. Chat history lists all conversations. Scribe Ai saves the most recent 32 finished results per chat, including their read state and the retained beginnings and ends of the output. Older results saved before read tracking remain available in the same control. Closing Obsidian or unloading the plugin stops running background commands.

When the model requests several independent Markdown notes together, Scribe can read up to three at a time. Each call must qualify as an authorized local read. The model receives the results in the order it requested them. A batch that includes an edit, an external source, or an approval runs in order.

An overwrite requires the model to receive every line of the file's current version in this task. For long notes, request smaller pages or use a local edit. Turning off **Tool calling** for the selected model also blocks local tool execution in every mode.


### Model context

Agent requests use fixed XML system instructions followed by approved project context, a session snapshot, and the conversation. The snapshot supplies the local date, time zone, and available Obsidian settings for the task. Scribe labels your typed request, attached references, quoted conversations, and approved plans separately. Later messages carry changes to the date, mode, rules, or collaboration state. Notes and tool results supply evidence for your request.

Replies stay in chat unless you request a save or edit. When you ask for notes from a particular period, Scribe uses the dates you specify, or the vault's daily note settings and the dates recorded in the notes. By default the week runs Monday through Sunday. The agent displays a short description of each built-in tool action in the chat and on any approval card for that action. Scribe enforces the current approval and read-only rules.

When a long chat approaches the model's input limit, Scribe Ai shortens older tool results and can ask the same configured model for a handoff summary. It restores the current mode, applicable rules and skills, and task or plan progress from local records. Diagnostic logs show estimated input by context layer and the cache counts a provider actually reported.

## Skills

Type `$` in a main or side chat to search for a skill. Choose a source when several skills have the same name. Type `/skills` to browse or switch skills on and off. A manually selected skill's complete instructions go to the selected model with that request. For automatic selection, the model receives eligible names and descriptions and can read matching skills and supporting files by name. Duplicate names include the source for selection. If any source fails to scan, the model can check which entries are available. Side chat stays read-only and subagents keep their role permissions. A skill does not grant permission to send data to another service or execute its scripts.

**Settings → Scribe Ai → Skills** manages copies in this vault's `.scribe-ai/skills` folder. Use **Add skill** to create with the agent, search supported local tools, or import a folder, ZIP archive or Markdown file. Local search checks supported skill folders and skill paths configured in the environment Obsidian was launched with. If you set a skill path only in a terminal startup file, import that folder directly. Review a generated draft or an import before saving. Editing and uninstalling affect the managed copy. **Use now** prepares a new chat draft. Seven bundled skills can be disabled, uninstalled or restored. A personal skill with the same name is preserved. Skill usage is counted locally when the model receives it.

**General** also lets you select shared skill directories for live access and adjust the model's skill catalog budget. Scribe finds `.agents/skills` under the vault root and along the path to attached vault notes or folders, or the active note when there are no attachments. Shared originals are read in place. To write a new skill to a shared directory, select that destination during creation or GitHub installation. Removing a shared directory takes effect on subsequent skill reads.

In an editable skill's details, open **Skill settings → Automatic recommendation scope**. Enter one vault-relative path per line. For example, `Meetings/Weekly.md` matches one note, `Meetings/` matches that folder and its contents, and `Projects/**/*.md` matches Markdown notes in that folder and its subfolders. Scribe checks attached vault notes or folders first, then falls back to the active note. Clear the setting to recommend the skill across the vault. Manual selection with `$` still follows the skill's usual availability. Shared and project skills can declare the same rules in the `paths` list in `SKILL.md`.

Use `$skill-installer` in chat to list the public OpenAI curated skills or install from a public GitHub folder. This contacts GitHub to retrieve the catalog or selected files. Installation shows the source and destination, and does not run downloaded scripts or install dependencies. The details page reports declared dependencies. Connections to external tool services are not supplied by the skill system.

## Search notes by tag, property and structure

In a normal chat with tool calling, ask in natural language for notes tagged AI, notes with a specific property, or notes containing a particular property value. The agent can combine these conditions with a folder, exclusions, comparisons, and Obsidian's section, block and task filters. The search uses Obsidian's desktop core Search engine, respects excluded files and task access, and returns vault-relative Markdown paths. The tool appears when the core Search engine exposes its native search handler. The query runs locally and matching paths are returned to the selected chat model for the reply.

## Web search

Open **Settings → Scribe Ai → Services**, choose a search provider, and turn on **Enable web search**. The agent decides when to search in chats that allow tools. **Ask for approval** previews the search query and its destination, **Approve for me** uses the same AI review as other tools, and **Full access** sends the query directly. Side chats, plan mode, and read-only subagents keep their restricted tool sets.

Zhipu Coding Plan uses the plan's search quota. DeepSeek uses its standalone Search API, which bills successful searches with results. Both can reuse the corresponding official model provider's linked key or use a key selected in Obsidian Secret Storage. Unlinking applies to search only and keeps the key in Obsidian Secret Storage. Exa offers public search subject to rate limits. Tavily requires its own API key and can use the free quota for basic searches. **Test search** sends one public query and may use provider quota.

Each search sends the query to the selected provider. The chat model receives the resulting titles, links, and excerpts, which may also be saved in chat history.

## Media generation and speech

Open **Settings → Scribe Ai → Models**, link each provider's own API key or supported sign-in, and add the image, video, or speech models you want. Choose a model separately for image generation, image editing, video generation, video editing, speech synthesis, and speech recognition in **Services → Media generation and speech**. The available choices follow the added models and their supported operations. Each model's editor shows the controls accepted by its provider and operation. Access and charging follow the selected provider, region, and plan.

Attach the original image, video, or audio to the current message when an operation needs it. Some video providers require a public HTTPS link. Include that link directly in your message when the selected model uses URL input. Edit operations save and preview a new file. An asynchronous video job retains its original provider connection and remote job ID so reopening the chat can resume checking it.

For example, Agent Plan Seedream offers image size, PNG or JPEG, and supported background controls. OpenAI image models expose render quality and, on supported editions, input fidelity. Agent Plan speech exposes sample rate, speaking rate, volume, and transcription formatting. Other speech models may offer codec, language, or speaker separation. [Ark visual models](https://console.volcengine.com/ark/region:cn-beijing/docs/agent-plan-personal-visual-models) · [Ark speech models](https://console.volcengine.com/ark/region:cn-beijing/docs/agent-plan-personal-voice-model) · [OpenAI images](https://developers.openai.com/api/docs/guides/image-generation)

Scribe saves defaults separately for each media model and operation. A model you have not configured uses the service defaults. **Ask for approval** shows the destination, operation details, and selected files before sending. **Approve for me** submits the preview to the selected chat model for automatic approval. **Full access** can send an available tool request directly within the task's permissions. Plan mode, side chats, and read-only roles keep their existing restrictions.

Open **Settings → Scribe Ai → Advanced → Media output folders** to set **Image output folder**, **Video output folder**, and **Generated speech output folder** independently. Use a path relative to the current vault, such as `Assets/Speech`. Leave a setting blank to keep its generated files in the original chat's private cache.

## MCP

Open **Settings → Scribe Ai → MCP** to add a local command or a remote MCP server. Choose Streamable HTTP for current servers and select the legacy SSE option if your server requires it. Use the Obsidian secret picker to link an existing key or create one. For remote servers, you can also use **Sign in** if the service supports browser sign-in. When you import MCP JSON or Codex TOML, Scribe saves recognized credentials in Obsidian Secret Storage using the server name and a numeric suffix for each collision. This covers headers, environment variables, tokens, OAuth client secrets, URL query parameters, and common command arguments such as `--api-key`. JSON export leaves out stored credential values. Imported servers start disabled. To run a local server, check its program, arguments, and working directory and approve the configuration on this device. An existing local server requires confirmation on first use after this update. Changes to the approved configuration require renewed confirmation. Use HTTPS for remote servers and HTTP only for a server listening on the same computer.

Local MCP programs receive `PATH` by default. On Windows, they also receive `SYSTEMROOT`, `COMSPEC`, `PATHEXT`, `TEMP`, and `TMP` when available. If an existing server needs `HOME`, `USERPROFILE`, `APPDATA`, or another variable, add its name to **Use local environment variables** in its settings. You can also set a specific value or link a secret under **Environment variables**. Changes to the server configuration require approval again.

Enabled servers can offer tools and resources to chats with tool access. MCP calls follow the permission mode selected in the chat composer. **Ask for approval** prompts you, **Approve for me** uses the same AI review as built-in tools, and **Full access** runs calls directly. Tool arguments go to the selected server. Tool results can be saved in the conversation and sent to the configured chat model. Text and structured data are supported. Supported image blocks and image resources are sent to vision models. Audio attachments are described in text. Use the server's **Tools** tab to enable or disable individual tools, or switch the server off to close the connection. With on-demand discovery, the model looks up parameter definitions through a fixed pair of tools. If the server offers text prompt templates, open **MCP** from the slash menu and explicitly select a template to bring its contents into an editable draft.

## Subagents

In automatic mode, the main chat decides whether independent parts of a task would benefit from parallel work. It can choose a configured role or write instructions for a role specific to the assignment. Open **Settings → Scribe Ai → Subagents** to change when it delegates, how many subagents can run, and whether they can delegate further. The defaults allow six active subagents per chat and delegation from the main chat.

Expand the main chat’s execution details to see **Started**, **Contacted**, and **Completed** activity. Select a subagent’s name to open its own tab in Obsidian’s right sidebar. Its chat shows the original assignment, questions, replies, revision instructions, and each submitted version in order. The main chat continues its independent work and gives one final response after checking the results. If the same key error occurs in two consecutive submissions, it stops the revision loop and uses the available information or asks for the missing decision.

Open **Subagents** above the input to send instructions, stop work, or close and reopen a subagent. Closing the chat tab lets subagents continue. Closing Obsidian saves recorded progress so you can inspect it after reopening.

The model uses six collaboration tools for starting work, contacting subagents, managing their status, waiting, reading saved results, and reviewing submissions. Only a subagent can use the contact tool to ask its delegator a question. When a question is pending, the model can answer it, list subagents, and read the material needed for its answer before returning to other work.

Subagents use your configured models and the main chat’s access and approval rules. The built-in explorer is read-only, including under Full access. A custom role can restrict its tools. By default, the selected model receives the assigned instruction and references for this task. Delegation can also include earlier chat context. Selecting a model for a custom role authorizes sending its assignments to that model’s configured service. A model request to a different service otherwise asks for your confirmation and shows the destination and content. Subagent requests add to the model usage shown in the chat.

## Conversation tools

Ordinary chats and writable subagents can list active or archived conversations in this vault, read and wait for a conversation, and create, message, fork, rename, archive or restore it. Conversation history returned by tools is reference material and can be sent to the selected model. Listing and reading have no per-call approval. The previous keyword history search and settings toggle have been removed.

Creating, messaging and forking follow the source chat's approval mode. A new chat starts in the background. A fork saves the copied history and waits for input. A message to an idle chat starts a turn. A message to a busy chat is accepted into its current turn and is marked delivered after it is saved there. The source turn shows a new chat as a card with its title and latest model reply. An existing chat receives the message body, and the source turn shows the same body when you expand **Sent a message to a chat**. Both open the destination tab. Archived or deleted chats leave the original record in place. The recipient sees a source label above the message, which opens the sending chat. Requests for approval appear in the recipient tab when it is open and in the source chat otherwise. To send a message, tell the assistant which conversation to contact and what to send. If the assistant asks about a specific recipient and message, your direct confirmation authorizes that delivery. An incoming message asking for a reply does not authorize a return delivery. The sending tool checks the source of the authorization and uses the source conversation's execution mode. Scribe verifies the target model connection again before sending. The target’s automatic reviewer receives the delivery body. It can also receive up to 3,600 bytes of source history when both runs use the same verified model endpoint.

## Side chat

Use **Ask in side chat**, `/side`, or `/btw` to open an independent conversation in Obsidian's right sidebar. When you first open it, Scribe captures the main chat's history, including known tool calls and results, as reference material. The main chat can continue independently. The sidebar displays its own messages and keeps the main chat's execution mode from the time it opened. It has a separate model selector. Confirm a new destination before sending the inherited context.

Side chat supports regular file, command, and online tools. It can create a chat in the background under its own execution mode. It can send a message to a conversation in the current vault by ID or exact title. With no target, it sends to the main conversation that opened the side chat. The existing approval and delivery rules apply, including merging into a busy recipient’s current turn. The source label on messages from side chat opens that side chat while it is open, then falls back to the parent chat after it closes. Its plans, message history and task list are temporary. Closing the pane stops its run and background commands. File changes verified by Scribe's file tools appear in the main conversation's change review. Usage and diagnostics are attributed to the main conversation.

### Slash commands

Select **Slash commands** next to **Add context** in the main chat, or type `/` at the start of the input. Use the arrow keys to move, Tab to complete a typed command, Enter to run, and Esc to dismiss. Start with a space when you want to send a command as plain text. The side chat menu offers skills, MCP services, export, and warnings.

Type the first few characters of a skill's name after `/`, then select it to add it to the draft. In the main chat, the same search also finds preset creation, saved presets, current goal actions, review targets and operations waiting for retry approval. Review and retry still ask for confirmation.

- Use `/mcp` to view configured services and their connection states. In the main chat, select a connected service, then write and send your task to use that service's tools. Calls follow the usual approvals.
- Use `/agents` (or `/subagents`) to choose a built-in or custom subagent. Send your task to start the selected role in the current chat.
- In the main chat, type `/` followed by the start of an MCP service or subagent name to select it directly from the suggestions.
- Select **Plan** from the command menu to add a Plan label beside permissions, then send the task for read-only planning. The agent can also enter planning during a task. Review or edit the private Markdown draft in the plan card. Select **Execute plan** to keep the exploration in context or **Execute in a fresh context** to start from the approved plan and its attached material. Use **Revise** to send feedback while staying in plan mode. Approval applies to the specific version shown in the card. Selecting Plan pauses any running goal. After closing Plan, resume that goal from its status bar.
- Select **Goal** from the command menu, then send the objective, or enter `/goal your objective`. The status bar shows time spent on model requests and tool work, with controls to edit, clear, pause, and resume. Chat tasks continue while tools or responses make progress. Goals continue when the agent produces new evidence or verifies an acceptance criterion. Rewording the remaining work alone leaves the goal paused. Select the status to view acceptance criteria and progress. Progress and time are saved with the chat. Reopening Obsidian leaves the goal paused until you resume it.
- Use `/diff` to see recorded Markdown edits made through Scribe's note tools. Small before-and-after snapshots stay in the local chat record. `/review` sends the selected note or changes to your configured model only after you confirm.
- Use `/recap` to see a progress summary or `/compact` to summarize older chat content for future turns. Both use your configured model. The full chat stays available locally.
- Select **Chat history** in the title bar to reopen a conversation. Select **Archive chat** in history or recent chats. Open **Archived** in the history popover to view archived chats or select **Unarchive chat** to return a conversation to the regular lists. `/export` saves a separate Markdown note, and `/presets` saves frequently used prompts and commands.

For an explicit note title or link requirement, include the vault path and `.md` extension, for example `The title of Projects/Index.md must be "Weekly notes".` In an automatic goal round the agent reports numbered evidence and remaining work separately from its reply. Scribe checks the latest read or saved edit against the current note before declaring the goal complete. A criterion that needs judgment can trigger one separate request to the same model and address used for the task. For a specific fact, Scribe can send the matching source line. A whole-note judgment needs sufficient original text. The review uses no tools and counts toward review usage. If the source has changed or the review cannot confirm completion, open the goal status to see what still needs verification.

## Development

Contributors and coding agents must follow the [feature integration rules](AGENTS.md#新功能如何接入现有规则) and the [project storage rules](AGENTS.md#插件数据存储).

```bash
npm install
npm run dev    # watch build into main.js
npm run build  # type-check + production bundle
npm run lint
npm test       # run all tests, including communication and cross-feature checks
```

The same tests run on pushes and pull requests. The test command also checks release metadata, rejected publication requests, and draft asset verification. New test files under `src/` are discovered automatically.

Copy `main.js` and `manifest.json` (plus `styles.css` if present) into
`<Vault>/.obsidian/plugins/scribe-ai/` and enable the plugin in
**Settings → Community plugins**.

## Releasing

1. Update `minAppVersion` if needed. Run `npm version patch --no-git-tag-version` to prepare the next patch, or replace `patch` with `minor` or `major` when needed. Run `npm run check:release` and push the release commit. It checks the plugin description and manifest, npm versions, and the minimum app version mapping.
2. In Obsidian Community, select **Review branch** and enter the full SHA of that commit. Wait until the preview finishes with zero **Error** entries. If you make a fix, review the new commit before releasing it. [Obsidian review guide](https://docs.obsidian.md/community-directory/manage-entry#fix-a-failed-review)
3. Push a Git tag equal to the manifest version on the reviewed commit. **Release artifacts** runs lint, tests, and the production build, compares the files with a second build, and signs all three files. Use the successful run that matches both the tag and SHA. [GitHub artifact attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations)
4. From the default branch in **Actions → Publish release**, enter the version and reviewed SHA and confirm the completed zero-error preview. The workflow verifies the signed files, checks the draft upload against the built files, and then makes the release public. An existing draft can provide release notes. Release files come from the verified tag build.

Use **Publish release** as the publishing entry point. A maintainer who publishes from the GitHub Releases page directly bypasses these workflow checks. Obsidian reviews the public release files after publication. [GitHub release permissions](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository) · [Obsidian review guide](https://docs.obsidian.md/community-directory/manage-entry)

## Model communication (desktop)

The communication layer pins `@earendil-works/pi-ai@1.6.1` and exposes its built-in provider catalog. Model HTTP requests use Node's network stack rather than Chromium, so third-party gateways are not limited by browser CORS. This makes the plugin desktop-only.

Open **Settings → Scribe Ai → Models**, edit a provider, and select **Fetch models**. Scribe Ai queries the provider catalog, Pi, and Models.dev and combines matching metadata. An authoritative provider list determines account candidates. A custom address uses its own catalog. The menu shows the source of the results. Leaving the Models page discards fetched candidates and cancels pending fetches. Pi and Models.dev receive public catalog requests without account credentials or vault content. See the [provider catalog audit for 1.0.4](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/1.0.4/docs/model-catalogs.md).

Check the models you want to add, or enter a model ID manually. Added models and explicit settings are saved in the vault. Model lists show catalog capabilities for image, audio, video and PDF input, reasoning, tool calling, and structured output.

An individual model's settings use matching catalog data from the current settings visit and bundled evidence. Saved manual settings take precedence. At request time, an automatic connection that needs online metadata is resolved before preparing or sending the prompt. Those fields are kept only while the operation needs them. Missing limits and effort levels use bundled model data or plugin defaults.

Select a model with **Image** enabled to send images in chat. Use **Add context** to select a file, paste a screenshot straight into the input, or send an Obsidian image link such as `![[diagram.png]]`. Public HTTP or HTTPS image links work directly when the URL has a supported image extension. For links without an extension, use a Markdown image embed such as `![Diagram](https://example.com/render?id=123)`. The plugin downloads the image without model credentials and sends the image bytes to the selected model. The Agent can read image files and direct image links returned by tools using **Read**, subject to the chat's permissions. Approvals for tool-initiated image downloads show the destination.

Scribe Ai accepts PNG, JPEG, GIF, and WebP, up to 5 MiB per image and up to 12 images or 12 MiB of images per model request. Individual providers may apply lower limits. Pasted screenshots appear as removable thumbnails. Select a thumbnail to enlarge it. Pasted screenshots and binary tool images are stored in the current vault's private `.scribe-ai/cache/` so queued tasks and interrupted runs can reopen them. The default 30-day cleanup protects referenced pasted images. Clearing the cache keeps pasted images needed by drafts and saved conversations. Deleting a chat removes its temporary output and deletes pasted images when the last live reference is gone. Conversation records store references, and unrelated later turns do not replay the image bytes.

In replies and saved chats, select a rendered image to enlarge it. Obsidian media links to files in the current vault display images or playback controls. Select a remote media link to load it from its host. Remote Markdown images, audio and video are shown as links. Supported video and audio play in the message after selection.

To use native video in an ordinary chat, select a supported video model and use the existing attachment picker. Model settings show whether the selected API has a video input format and whether it needs an HTTPS link. Inline attachments have a combined 12 MiB limit. For a supported GLM Chat connection, include a direct HTTPS video URL as a Markdown embed, for example `![Video](https://example.com/clip.mp4)`. The selected provider receives explicit video attachments or URLs for the current task. Binary contents are loaded for the request and kept out of chat history. See the [video connections verified for 1.0.4](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/1.0.4/docs/model-catalogs.md#固定-json-schema-和视频输入).

Open **Settings → Scribe Ai → Services** to choose **Local video analysis model** and **Linked video analysis model** separately. The local selector lists enabled model connections that accept video bytes. The link selector also lists connections that require HTTPS video links. A message with both sources uses the corresponding selection for each video.

In an ordinary chat, attach a file or embed a public HTTPS address whose path ends in a supported video extension. The link-only routes receive that address and retrieve the video themselves. Other routes receive video bytes prepared with locally installed FFmpeg and ffprobe. Scribe Ai checks the media and converts it to compatible MP4 when needed. Each locally prepared source is limited to 128 MiB and each prepared video to 12 MiB.

The selected video provider receives the video or link and your current question. Each dedicated analysis requires a provider receipt showing that video input was processed. Scribe Ai reads Gemini video usage and explicit video token counts from Chat Completions and Responses. A connection can support video input without providing that count. The chat model receives the timestamped analysis as context. If preparation, delivery confirmation, or analysis fails, the chat request stops with the reason. Scribe saves each confirmed video result. After interruption or a failed batch, retrying in the same chat with the same question, source and connection can reuse the items already processed. Video examples in code and links supplied only by a generated plan stay as text. Temporary files are kept in the vault cache and removed after preparation. **Use chat model** selects the direct path for that source only. Existing video analysis settings initially carry over to both selectors.

Open **Settings → Scribe Ai → Services → PDF analysis** and select a PDF-capable model that the plugin can use with its configured API. In an ordinary chat, use **Add context** to attach a PDF file of up to 12 MiB. The selected PDF provider receives the original file and your current question. The chat model receives the analysis report as reference material. The plugin prompts for a model as soon as you attach a PDF without a usable selection, and stops before sending to the chat model if analysis fails. Conversation records retain each report and its model usage. Resuming with the same question, file contents and connection can reuse a saved report.

**Structured output** lets the Agent supply a JSON Schema for its next answer when a task needs fixed fields and types. The setting is a capability declaration. Ordinary answers use the usual format.

Model settings, connection tests, and chat resolve the API protocol and base URL together. Model overrides take precedence over provider overrides. Leave the model address blank and select its automatic protocol option to follow the resolved connection. For an unlisted model, Scribe Ai can use a compatible connection when the provider's protocol and address are unambiguous. When they cannot be resolved, select a protocol or enter its base URL before sending. Custom endpoints can still be configured explicitly.

OpenCode Zen and Go use the supported protocol for the current plan. A newly discovered model needs a verifiable route or an explicitly selected protocol. Connections that mix plans or protocols are rejected before sending. Azure can resolve its address from account configuration. A task checks its resolved connection again before subsequent model requests. See the [OpenCode inference API](https://opencode.ai/docs/console/api/inference/).

You can enable several providers at once in **Models** and choose the model to use in chat. Turning a provider off hides its models from new selections and keeps its configuration and running tasks. If it held the chat default, Scribe Ai selects another enabled model when one is available. Turn the provider back on to resume an interrupted task that used one of its models.

Select **Fetch models** in a provider's settings to look up current candidates, then select the models you want to add. For **Volcengine Agent Plan** and **Volcengine Coding Plan**, the candidates come from each plan's public documentation. Check the Ark console for your account's access. See the [model catalog notes for 1.0.4](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/1.0.4/docs/model-catalogs.md).

In the **MiniMax** provider group, select the **M Plan** entry for your region and link its subscription key. Each M Plan entry has its own credential link, including where an endpoint is shared with pay-as-you-go. Add **MiniMax-M3.1-Flash** to use it in chat. The service defaults to Anthropic Messages and can also use the official OpenAI Chat Completions and Responses routes. [International setup](https://platform.minimax.io/docs/m-plan/other-tools) · [China setup](https://platform.minimax.cn/docs/m-plan/other-tools)

### Credentials

Credentials are managed by **Obsidian SecretStorage**, never by `data.json`:

1. Open **Settings → Scribe Ai → Models** and select **Add provider** or edit an existing provider.
2. Link an existing Obsidian secret or create one with your API key. The plugin stores only the secret ID. If you previously relied on a `scribe-ai-<providerId>` name alone, link that secret explicitly.
3. Add the models you need and save. Unlinking a secret or removing a provider leaves the secret in Obsidian for other configurations that may use it.

Built-in models use explicitly linked credentials. Removing the link also prevents authentication with keys inherited from the Obsidian process. Remote model endpoints require HTTPS. Loopback endpoints can use HTTP. OAuth token refreshes across chat and connection tests are serialized by the linked secret and written back to that secret. Secrets, request bodies, response bodies, and query strings are excluded from communication logs.

### Network

Streaming responses support cancellation, gzip/Brotli/deflate decoding, backpressure, and connection/first-byte/stream-idle timeouts. Remote model and MCP connections use HTTPS, with HTTP available for services on the same computer. The plugin's network channel blocks automatic redirects to a different site. If a service has moved, configure its new URL directly. Proxy resolution order is plugin setting, environment variables, Electron system proxy (best effort), then direct connection. Local addresses and `NO_PROXY` targets bypass proxies. To use an authenticated proxy, enter the credentialed URL and select **Save proxy**. The credentials are stored in Obsidian SecretStorage. Unlinking them stops Scribe from using them, and the saved secret remains available in Obsidian.

HTTPS image downloads can use the configured local proxy when the system resolver returns synthetic addresses for public hostnames. The public-image checks still reject private destinations and literal synthetic addresses.

Run the local transport and protocol integration tests with:

```bash
npm run test:communication
```
