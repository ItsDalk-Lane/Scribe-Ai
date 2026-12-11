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
| Comments, remarks, skills, and long-term memory | Plugin application data. Manage them from the corresponding panel or settings tab |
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

- Under **Advanced**, set the log and temporary result retention periods. **Clear cache** removes diagnostic logs and eligible temporary tool output. Save any error details you need before clearing.

  ![① Use Log retention to choose how long logs are kept. ② The next dropdown sets the lifetime of temporary results. ③ Clear cache removes diagnostic logs and eligible temporary tool output.](../../../readme/en/data-log-retention.png)

- Back up the vault including hidden application data. Check what your chosen sync or backup tool actually includes.
- On a new device, verify credentials, proxy settings, working folders, and automation. Markdown exports and copies of plugin files do not transfer Obsidian Secret Storage.
- Logs and request records can include note text and private paths. Share only the relevant parts and remove sensitive details first.

[Permissions and approvals](permissions.md) · [Troubleshooting](troubleshooting.md)
