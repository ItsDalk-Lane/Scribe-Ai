[User guide](../README.md) / How-to guides

# Long-term memory V2

V2 loads by default on fresh installs and upgrades without a version selection. Memory starts off in a new store. An explicit legacy selection or a rollback keeps memory inactive. Choose V2 in Personalization and reload the plugin before turning on memory and reviewing permissions. Legacy files and permissions are never imported automatically. See [legacy data](memory.md).

## Save a project rule

Suppose you want the Agent to put conclusions before evidence in weekly reports for just one project.

1. Open the memory center from that project's chat, Personalization in Settings, or the command palette. Check the workspace at the top. Other workspaces open read-only. Return to the relevant workspace to edit its records.
2. Add a memory, choose the current workspace, and enter “when drafting a weekly report” as the condition. Check the short text intended for the model and its estimated size. Saving a manual entry requires no model call.
3. Choose on-demand loading for a rule that applies only to relevant tasks. To give a rule priority on every eligible request, create a pinned memory or pin an existing entry. Reorder pins to decide which ones take priority when space is limited.
4. Check the master switch in memory settings. A new store starts with memory off. Once enabled, the next eligible request can include the rule.

Regular and note chats can use personal and conversation memories only. They never inherit the most recent Agent workspace. Sharing a personal entry makes it available to other eligible conversations in this vault. Review the short text before confirming. Plan mode has read-only access. Side chats and subagents do not inherit hidden memory from the parent task.

## Look up original messages from other chats

1. In the memory center, enable **Settings → Chat originals** and allow the chat model to receive excerpts. Both options default to off and apply to new tasks. Archived chats require a separate opt-in.
2. In the main Agent chat, ask for the original wording from another chat, using a specific term such as a project name. V2 searches user messages and assistant replies in the current workspace on demand, including messages that never became memories. Current-chat search remains available separately.
3. Deep recall searches with your question and terms from related memories, then checks nearby replies and short follow-up corrections. It needs separate permission to send excerpts to the deep model and may incur model charges. Requests with original chat messages wait for verification before returning.
4. Use **Organize & history → Chat originals** to filter by date, speaker or text, and exclude, restore or permanently exclude messages. The original conversations are kept.

“How did I describe the Pine palette?” usually needs only a keyword search. For “We changed the palette later. Which version did we settle on?” the main model can request deep recall directly. Check the recipient and material in the approval prompt. You can also ask for keyword search only.

Each result identifies its source so the model can distinguish your words, an assistant's suggestion, and a saved memory summary. Looking up a quote does not save it as a memory.

## Skip memory for one turn

Turn on **Skip memory for this turn** by the input before sending or queuing your message. You can also write “No memory this turn” in the direct instruction. This disables automatic loading, memory tools, deep recall, and learning for that turn. An interruption can narrow permissions for the active task. Later interruptions cannot restore them. Requests already sent cannot be recalled. Chat history and attachments you choose to share may still be part of the conversation.

## See what was sent

Click the counts by a reply or choose an individual request in the delivery view. Tool calls and retries can produce several requests in one task. Pinned text follows history, recalled text goes near the end, and memory tool results are listed separately. When there is no confirmed send, the view shows a preview or an explanation. Changes to permissions, sources, versions, or the recipient can hide old content. The record shows what went into a request. It cannot establish whether the model used it.

Tokens measure input length. A new store allows 1,200 tokens for pins and 800 tokens for up to three recalled entries. Each budget includes headings, references, and formatting. If the whole request is too large, lower-priority recalled entries are removed first, followed by lower-priority pins. Shorten the text, reorder entries, or adjust budgets. Workspaces can override limits or return to vault defaults. Regular chats use vault settings.

## Control what leaves the device

- Fast retrieval runs locally. Text search works without a local embedding model. The selected text travels with the request to the chat model.
- Automatic extraction, model-assisted consolidation, and deep recall each require permission. Check the model, endpoint, limits, and permission to share excerpts. Extraction and update decisions share one authorization. Consolidation and topic rebuilds share another. Sharing original excerpts with the chat model and with the deep model requires separate choices.
- Review pending entries, changes, selected history, and background jobs in the memory center. Check the source and scope before accepting a suggestion. A missing permission and an exhausted quota require different actions. See [usage](../reference/usage.md) for costs.

## Turn off memory and manage records

In **Settings → Long-term memory · entire vault**, choose **Disable & revoke**. Confirming stops automatic reads and writes for the vault and revokes permissions. Saved memories and budgets stay in place. Content already sent to a model cannot be recalled.

Unpinning returns an entry to on-demand loading. Disabling retains the entry and stops automatic use. Forgetting removes it from active memory. An undo action appears where available. Review affected versions and links before purging. Purging is permanent. Chats have their own storage and remain intact.

## Rebind after moving a vault or changing your local identity

Choose **Preview rebinding** to check the current and target database versions, the number of entries kept and the grants to revoke. Cancel to leave the database unchanged. On confirmation, Scribe upgrades the database if needed and binds it to this vault and local identity. Prior grants and unfinished jobs expire. An interrupted upgrade rolls back. Reopen the library to preview and confirm again. Check which permissions you want to grant after rebinding.

## Import legacy memories

With memory enabled, choose **Preview** under **Organize & history → Import legacy**. Check the source, workspace mapping, pending entries and skipped items. Select the records you need and confirm the import. The original files stay unchanged.

Only memory content is imported. The old master switch, budgets, model permissions and background state do not carry over. To adjust capacity, open **Settings → Memory budgets**. If the service is unavailable, check the selected version and reload status. Keep the data directories intact.

See [data storage and sharing](../reference/data.md).
