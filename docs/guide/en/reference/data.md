[User guide](../README.md) / Reference and troubleshooting

# Data and outgoing requests

Scribe Ai saves chats and plugin state locally in your vault. Cloud models and external services can receive inputs needed for a task. Check the selected model, attached references, and enabled services before using personal notes or team material.

> These defaults apply to the development branch. Standalone traces in the **1.2.5 release** may include prompts, inputs and reply excerpts. To remove earlier content after upgrading, see the cleanup instructions below.

## Where data lives

Go to **Settings → Scribe Ai → Advanced → Data directory** to see **Plugin data** and **Diagnostic logs** and open their folders. Plugin data is under the vault's hidden `.scribe-ai/` directory.

![① Open Advanced and find Data directory. ② Hover over the question mark by Plugin data to see the full path. ③ Click Open folder to see it in your file manager. ④ Diagnostic logs has its own Open folder button on the next row.](../../../readme/en/data-storage-folders.png)

| Data | Where to find it |
| --- | --- |
| Notes and files written directly to the vault | The original path or the task's output path. Media can use configured output folders |
| Chats, tasks, and attachment records | Plugin application data. Reopen conversations from history, or run `/export` for a readable Markdown transcript |
| File changes at the end of a reply | Expand a file to review each operation. Line counts add up across operations. The local chat record keeps changed text lines and nearby context, reusing existing note snapshots when available. Sensitive, binary, and oversized changes show only the operation. Missing historical differences are never reconstructed from current files |
| Comments, remarks, and skills | Plugin application data. Manage them from the corresponding panel or settings tab |
| Local knowledge base | `.scribe-ai/knowledge/knowledge.sqlite` stores content fingerprints, chunks and locations, knowledge points, entities, relations, vectors, build failures and usage records; `config.json` in the same directory stores scope, models, limits and authorization bindings. Clearing the index preserves original files and settings. Exclude it from folder sync because vectors can contain sensitive information. Standalone knowledge traces keep call metadata only. Model responses can still quote excerpts |
| Chat originals and built-in model | `.scribe-ai/retrieval/` holds message locators, identity and migration records and the built-in model cache. Upgrading clears old chat vectors on this device. The keyword index is built in memory on demand. |
| [Memory](../workflows/memory-v2.md) | In `.scribe-ai/memory-v2/`, `resident.sqlite` holds personal rules and the directory. `archive.sqlite` contains facts, evidence, versions, settings and jobs. Treat both as sensitive. Chats are separate. |
| Legacy memory | The old Markdown files, single database and caches stay in place. Scribe leaves them out of the new databases and does not rescan chats automatically. Back up both current databases together before an upgrade. |
| Public model catalog | The compressed Models.dev catalog in `.scribe-ai/cache/models-dev-catalog.json.br` remains available offline. Model configurations are stored separately in settings. |
| Reasoning levels from official documentation | `.scribe-ai/cache/model-effort-docs.json.br` stores public documentation URLs and paths, protocols, public model IDs, check times and parsed effort information. Only a manual refresh checks the documentation. Page text is discarded. See [provider settings](../start/models.md) for connections and cache lifetimes. |
| Usage | A separate local ledger. Deleting a conversation can leave its usage in the aggregate |
| Model request contents and tool records | Chat requests stay with their conversation. Quick actions and inline completions keep only usage and call details in `.scribe-ai/usage/traces/` by default. With content retention enabled, selected text, note excerpts and replies may also be stored. Standalone knowledge base requests always keep only metadata and usage. |
| Transcription progress | `.scribe-ai/knowledge/transcribe/` holds page progress and completed text. The output note is saved beside the original PDF |
| Books and history | The book folder contains Markdown drafts and project material. `.scribe-ai/novels/` separately holds assistant chats, candidates and undo records. A manuscript export omits these records |
| Originals and backups | Automated rewrites keep originals and drafts in `.scribe-ai/rewrite-history/`. File tools save copies in `.scribe-ai/conversations/chat-id/backups/`. You can export these before deleting a chat. Both locations may contain complete notes. Protect them as you would the originals. |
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
| Chat originals | Keyword matching runs locally. Only authorized new tasks can send excerpts from the current workspace to the chat model. Deep recall also requires excerpt access for the deep model. Archived chats are excluded by default. |
| Memory | Authorized chat models may receive personal rules, topic entries, recalled facts and query results. Deep recall and original excerpts have separate permissions. |
| Automatic learning and maintenance | Selecting an organization model can send eligible user excerpts, tool results and records from queued tasks after a fresh check. Preference comparisons may include verified phrases from different workspaces in this vault. They omit workspace paths and conversation IDs. |
| Document review | Previewing and comparing lines locally makes no model call. Confirming a one-time review sends selected lines, anonymized locations and instructions to the organization model. The result is temporary. Keeping material and allowing local embeddings are separate choices. |
| Legacy memory review | Prior task and usage records remain. The plugin no longer runs old reviews or reuses old model permissions. |
| Automatic approvals, summaries, and goal review | The applicable model can receive proposed operations, diffs, or evidence relevant to that work |
| [Selection quick actions](../workflows/editor.md) | The chosen model receives the prompt and processed selection. Wiki links and local Markdown links in a Markdown selection can include entire notes and one more level of linked notes, even for a short selection |
| Completion and AI annotations | The applicable model can receive nearby text or note context around an annotation |
| Agent browser | Sites receive requests. Background windows can share Web viewer sign-ins. Page text, extraction results or screenshots can reach the chat model |
| Scanned PDF transcription | After confirmation for each document, the vision model receives page images one at a time. Indexed output notes are also processed under the knowledge base permissions |
| [Novel studio](../workflows/novel.md) | Review the recipient, draft, context and attachments before confirming an AI request. Book search is separate from knowledge base permissions. Eligible notes in an indexed book folder can also reach knowledge base models |
| Cache warming | Off by default. When enabled, it can resend a request with context to the same model during idle time and incur charges. See [usage](usage.md) |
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

If you cancel the preview or deny access before sending, Scribe does not mark those materials as sent. When you reopen a chat, Scribe checks the destination, the note version and your current permissions. If an attached note has changed, Scribe leaves it out of the original request when replaying the chat. Attach it again to share the new version.

The model service may have received a request even if no reply arrived. Scribe retries saving missing delivery records locally. That step does not resend the request.

## Clean up or migrate

- Under **Advanced → Data directory → Standalone request content**, choose usage and metadata only, a retention period or indefinite retention. The default affects new requests and keeps existing content. With a time limit, expired content is hidden from details immediately. Cleanup runs on a settings change, at startup and every six hours while running. Use **Clear standalone request content → Clear now** and confirm to remove stored prompts, inputs, replies and error text while keeping usage totals, chats, notes and backups.
- Under **Advanced → Compress inactive chats**, choose how long to wait after the last write. The default is 24 hours. The plugin checks at startup and every six hours. Compression preserves all messages, stream fragments and usage traces. Continuing a chat starts a new writable segment. New archives use Brotli. Inactive Gzip segments are converted after the same interval. The plugin verifies the decompressed contents before removing the original. **Do not compress** pauses conversion and keeps existing archives readable.
- Usage updates and streamed output can reference earlier records in the same segment. When syncing or moving chats, keep the entire conversation folder, including all `.jsonl`, `.jsonl.gz`, and `.jsonl.br` segments. Update the plugin on all devices to a version that supports Brotli before syncing.

- Under **Advanced**, set the log and temporary result retention periods. **Clear cache** removes diagnostic logs and unused temporary files. The plugin checks chats, queued messages, subagents, drafts, request traces, and background jobs. It keeps files written in the last minute and defers cleanup if jobs are active, references cannot be verified, or files change. Startup and manual cleanup also check retired model caches and obsolete history pages. Save any error details you need before clearing.

  ![① Use Log retention to choose how long logs are kept. ② The next dropdown sets the lifetime of temporary results. ③ Clear cache removes diagnostic logs and eligible temporary tool output.](../../../readme/en/data-log-retention.png)

- Before moving, close Scribe and back up the entire `.scribe-ai/memory-v2/` directory, including both databases and `archive-vectors.json` if present. Chats live separately in `.scribe-ai/conversations/`. Purging saved document memory removes derived content and plugin-managed vectors. The original files remain. Manage your own backups and synced copies separately.
- Legacy Markdown and `.scribe-ai/long-term-memory/` may retain old text. Check the actual backup and sync scope. Permanent removal of memory records needs separate confirmation in the memory center. Original chats remain.
- On a new device, verify credentials, proxy settings, working folders, and automation. Markdown exports and copies of plugin files do not transfer Obsidian Secret Storage.
- Logs and request records can include note text and private paths. Share only the relevant parts and remove sensitive details first.

[Usage and model request traces](usage.md) · [Permissions and approvals](permissions.md) · [Troubleshooting](troubleshooting.md)
