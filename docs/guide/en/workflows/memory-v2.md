[User guide](../README.md) / How-to guides

# Long-term memory V2

V2 loads by default in new vaults and upgrades without a version selection. Vault memory starts off. After an explicit legacy selection or rollback, open memory settings from **Personalization**, choose **V2 (isolated)** under **Memory runtime** and reload the plugin. Old files and permissions are never imported automatically. See [legacy data](memory.md).

## Memory settings and your first project rule

Suppose you want the Agent to put conclusions before evidence in weekly reports for just one project.

1. Open the memory center from that project's chat, Personalization in Settings, or the command palette. Check the workspace at the top. Other workspaces open read-only. Return to the relevant workspace to edit its records.
2. Open **Settings → Long-term memory · entire vault**, choose **Enable V2**, and confirm. If **Prior permissions** appears, review and clear those permissions first. Wait for memory settings to show **On** before adding a memory or resident entry or enabling chat search.
3. Choose **New memory**, select this workspace, enter the rule, and set its condition to “when drafting a weekly report.” Review the short text the model can receive and its estimated size. Saving manually makes no model call.
4. Leave **Make resident** unchecked for on-demand retrieval. To give the rule priority on each eligible request, check that option or use **New resident**. When space runs short, earlier entries take priority.

Regular and note chats can use personal and conversation memories only. They never inherit the most recent Agent workspace. Sharing a personal entry makes it available to other eligible conversations in this vault. Review the short text before confirming. Plan mode has read-only access. Side chats and subagents do not inherit hidden memory from the parent task.

## Look up original messages from other chats

1. After enabling vault memory, open **Settings → Chat originals** in the memory center. Turn on **Search chat originals** and, if needed, **Include archived chats**.
2. On the same settings page, expand **Chat model & sources**. Check the recipient under **Source excerpts for the chat model**, choose **Authorize** and confirm. Search and excerpt access both start off. Permission applies to new tasks.
3. Start a new task in main Agent chat. Try “Find the original wording about the Ink Pine palette in other chats.” Scribe searches user messages and assistant replies in the current workspace by keyword, even if they never became memories. Current-chat search is separate.
4. Deep recall can check adjacent exchanges for corrections. Under **Settings → Deep recall**, authorize the deep model and **Source excerpts for deep recall** separately. Requests involving original messages wait for verification and may incur fees. Revoking excerpt access alone does not stop all deep calls.
5. In **Organize & history → Chat originals**, filter by date, role or content. You can exclude, restore or permanently exclude messages. Permanent exclusion keeps the original conversation.

“How did I describe the Ink Pine palette?” usually needs only a keyword search. For “We changed the palette later. Which version did we settle on?” the main model can request deep recall directly. Check the recipient and material in the approval prompt. You can also ask for keyword search only.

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
- To turn repeated, verified actions into a proposed new skill, enable **Skill suggestions** separately. Saving requires human review. See [troubleshooting](../reference/troubleshooting.md) for evidence requirements.

## Turn off memory and manage records

In **Settings → Long-term memory · entire vault**, choose **Disable & revoke**. Confirming stops automatic reads and writes for the vault and revokes permissions. Saved memories and budgets stay in place. Content already sent to a model cannot be recalled.

Unpinning returns an entry to on-demand loading. Disabling retains the entry and stops automatic use. Forgetting removes it from active memory. An undo action appears where available. Review affected versions and links before purging. Purging is permanent. Chats have their own storage and remain intact.

## Rebind after moving a vault or changing your local identity

Choose **Preview rebinding** to check the current and target database versions, the number of entries kept and the grants to revoke. Cancel to leave the database unchanged. On confirmation, Scribe upgrades the database if needed and binds it to this vault and local identity. Prior grants and unfinished jobs expire. An interrupted upgrade rolls back. Reopen the library to preview and confirm again. Check which permissions you want to grant after rebinding.

## Import legacy memories

With memory enabled, choose **Preview** under **Organize & history → Import legacy**. Check the source, workspace mapping, pending entries and skipped items. Select the records you need and confirm the import. The original files stay unchanged.

Only memory content is imported. The old master switch, budgets, model permissions and background state do not carry over. To adjust capacity, open **Settings → Memory budgets**. If the service is unavailable, check the selected version and reload status. Keep the data directories intact.

See [data storage and sharing](../reference/data.md).
