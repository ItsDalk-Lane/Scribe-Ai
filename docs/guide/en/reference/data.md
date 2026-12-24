[User guide](../README.md) / Reference and troubleshooting

# Data and outgoing requests

Scribe Ai saves chats and plugin state locally in your vault. Cloud models and external services can receive inputs needed for a task. Check the selected model, attached references, and enabled services before using personal notes or team material.

## Where data lives

Go to **Settings → Scribe Ai → Advanced → Data directory** to see **Plugin data** and **Diagnostic logs** and open their folders. Plugin data is under the vault's hidden `.scribe-ai/` directory.

![① Open Advanced and find Data directory. ② Hover over the question mark by Plugin data to see the full path. ③ Click Open folder to see it in your file manager. ④ Diagnostic logs has its own Open folder button on the next row.](../../../readme/en/data-storage-folders.png)

| Data | Where to find it |
| --- | --- |
| Notes and files written directly to the vault | The original path or the task's output path. Media can use configured output folders |
| Chats, tasks, and attachment records | Plugin application data. Reopen conversations from history, or run `/export` for a readable Markdown transcript |
| Comments, remarks, and skills | Plugin application data. Manage them from the corresponding panel or settings tab |
| Local knowledge base | `.scribe-ai/knowledge/knowledge.sqlite` stores content fingerprints, chunks and locations, knowledge points, entities, relations, vectors, build failures and usage records; `config.json` in the same directory stores scope, models, limits and authorization bindings. Clearing the index preserves original files and settings. Exclude it from folder sync because vectors can contain sensitive information. Standalone knowledge traces keep call metadata only. Model responses can still quote excerpts |
| Chat memory and built-in model | `.scribe-ai/retrieval` stores memory vectors, content fingerprints, message locators, versions, recall times and migration records, plus the built-in model and runtime in the `models` subfolder. Keyword indexes are rebuilt in memory. Exclude the cache from folder sync because vectors can contain sensitive information |
| Long-term memory | Memory Markdown lives in the vault memory folder (default `Scribe 记忆/`, configurable in long-term memory settings). The current and all previously configured memory folders are always excluded from the local knowledge base and ordinary note indexes; changing the folder rechecks the knowledge index and removes copies from newly excluded locations. `.scribe-ai/long-term-memory/` stores indexing, versions, undo history, vectors and review/cleanup state (custom folders use separate private state files), which may contain old content kept for undo. Memory files store organized summaries and verification notes, not full chat originals, model requests or traces. Purging removes memory files, hidden copies, undo history and related suggestions, but never deletes original chats |
| Public model catalog | The compressed Models.dev catalog in `.scribe-ai/cache/models-dev-catalog.json.br` remains available offline. Model configurations are stored separately in settings. |
| Usage | A separate local ledger. Deleting a conversation can leave its usage in the aggregate |
| Model request contents and tool records | Conversation and diagnostic records. Open **Usage → Model request trace** to inspect available details |
| API keys and recognized MCP secrets | Obsidian Secret Storage. Plugin settings store credential references and connection details |
| Local workspaces, command permissions, and automations | These include state tied to the machine or local vault profile. Verify them after moving devices |

Markdown export is for reading chat messages. Back up application data if you need run state, request records, or retained attachments.

## What can be sent outside the machine

Review the selected model and attached references in the composer before sending. To check the endpoint, open its Base URL in **Models**. To check annotation sharing, go to **Services → Comments and remarks**.

![① Check the model selected in the composer. ② Check the attached Launch Brief note. ③ Click the cross on its reference label to remove it.](../../../readme/en/data-outgoing-composer.png)

![① Open Comments and remarks in Services. ② Check Send annotations with referenced notes. When enabled, relevant annotations can be included when you attach a note.](../../../readme/en/data-annotation-sharing.png)

| Feature | Recipient and material |
| --- | --- |
| Regular and Agent chat | The selected model endpoint can receive instructions, selected history, sources, annotations, and relevant tool results |
| Local knowledge base | Built-in inference processes text on the device. LM Studio receives text at the local endpoint. Turning on the knowledge base with provider models counts as authorization. Extraction sends original passages. Embedding sends original passages and derived knowledge points, titles, entities and relations. Deep retrieval sends queries and candidate summaries. The first enable, a receiver change or scope expansion shows a local pre-scan before anything is sent or indexed. A failed scope scan shows its diagnostic and blocks confirmation. While the service is on, matched excerpts shown in a conversation are sent to the current chat model as tool messages. Turn it off to stop reads and further vectorization |
| Chat history search | Built-in inference processes text on the device. LM Studio receives text at the local endpoint. Turning on history search with a provider embedding model counts as authorization. Message passages from chats being vectorized, including archived chats, and search queries are sent to that model. This service does not use the knowledge base pre-scan. Turn it off to stop reads and further vectorization |
| Long-term memory review | After enabling and explicitly authorizing automatic learning, the review model receives checked short evidence only, such as user wording excerpts and real verification results. It does not receive whole chats, tool output, or traces. Reviews use each task's original model by default or a fixed review model you select. Authorization binds the actual address and credential digest; changing the model or receiver revokes it. Calls obey the per-call UTF-8 byte limit, up to 1500 output tokens and up to 3 attempts per task, and daily and monthly call limits, and are counted separately as **Memory review** in Usage. Preview lists each task's actual receiver model and sanitized address; chat feedback carries only limited metadata such as adopted IDs, versions and status, never memory or history text. History distillation also requires preview and confirmation, never bulk automatic upload; untraceable tasks from older chats without saved fork origin are marked unavailable. Viewing a source original in the memory center reads the committed chat record on demand and is not provided to models automatically |
| Automatic approvals, summaries, and goal review | The applicable model can receive proposed operations, diffs, or evidence relevant to that work |
| Completion, selection actions, and AI annotations | The selected model can receive nearby editor text, a selection, an action prompt, or surrounding annotation context |
| [Automation and lifecycle hooks](../workflows/automation.md) | The rule's model can receive note text for summary or rewrite. An Agent task sends the rule prompt, which can include event details and material read by the task |
| Web search and fetch | The selected search service can receive the query, URL, and provider-dependent inputs such as the original question or localization IP |
| Document, image, or video analysis | The analysis model or parser can receive the original file, URL, or question. Results can be passed on to the chat model |
| Image or video generation, editing, and speech | The media provider can receive the prompt, text, image, video, or audio needed to perform the operation |
| MCP | The selected remote server receives tool arguments. With a local server, the process you configured receives them and controls its own subsequent actions |

Check forwarding and processing settings even when the endpoint is on a local network. After changing models, proxies, or external services, review the recipient again. Providers can charge for requests. [Usage and model request traces](usage.md)

### Review the destination before resuming

1. In an Agent chat with a resumable task, click **Review before resuming** in the composer.

   ![① Click the Review before resuming play icon. It opens a review window before the first request is sent.](../../../readme/en/data-resume-action.png)

2. Check the destination and model, expand the original attachments, and read the first request. Select **Resume task** when ready. Later requests can include more chat history and new tool results.

   ![① Check the destination and the model below it. ② Expand the files and folders from the saved task. ③ Scroll through the contents of the first request. The address here belongs to the local demo.](../../../readme/en/data-resume-review.png)

## Clean up or migrate

- Under **Advanced → Compress inactive chats**, choose how long to wait after the last write. The default is 24 hours. The plugin checks at startup and every six hours. Compression preserves all messages, stream fragments and usage traces. Continuing a chat starts a new writable segment. New archives use Brotli. Inactive Gzip segments are converted after the same interval. The plugin verifies the decompressed contents before removing the original. **Do not compress** pauses conversion and keeps existing archives readable.
- Usage updates and streamed output can reference earlier records in the same segment. When syncing or moving chats, keep the entire conversation folder, including all `.jsonl`, `.jsonl.gz`, and `.jsonl.br` segments. Update the plugin on all devices to a version that supports Brotli before syncing.

- Under **Advanced**, set the log and temporary result retention periods. **Clear cache** removes diagnostic logs and unused temporary files. The plugin checks chats, queued messages, subagents, drafts, request traces, and background jobs. It keeps files written in the last minute and defers cleanup if jobs are active, references cannot be verified, or files change. Startup and manual cleanup also check retired model caches and obsolete history pages. Save any error details you need before clearing.

  ![① Use Log retention to choose how long logs are kept. ② The next dropdown sets the lifetime of temporary results. ③ Clear cache removes diagnostic logs and eligible temporary tool output.](../../../readme/en/data-log-retention.png)

- Back up the vault including hidden application data. Check what your chosen sync or backup tool actually includes. Memory Markdown syncs with the vault; undo records and vectors under `.scribe-ai/long-term-memory/` can contain old content, so exclude them when needed. Deleting a memory only stops recall; purge it with a separate confirmation in the memory center when permanent removal is needed. Original chats are kept.
- On a new device, verify credentials, proxy settings, working folders, and automation. Markdown exports and copies of plugin files do not transfer Obsidian Secret Storage.
- Logs and request records can include note text and private paths. Share only the relevant parts and remove sensitive details first.

[Permissions and approvals](permissions.md) · [Troubleshooting](troubleshooting.md)
