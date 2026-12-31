[User guide](../README.md) / How-to guides

# Memory

Memory starts off in a new vault. It starts with empty databases and learns from eligible tasks completed after you enable it. Existing databases, caches, and Markdown files stay untouched. Scribe does not scan older chats automatically. See [legacy data](memory.md).

## Memory settings and your first project rule

Suppose you want the Agent to put conclusions before evidence in weekly reports for just one project.

1. Open the memory center from that project's chat, Personalization in Settings, or the command palette. Check the workspace at the top. Other workspaces open read-only. Return to the relevant workspace to edit its records.
2. Enable memory under **Settings → Memory · entire vault**. To enable automatic learning, choose a memory organization model. Manual editing and local search work without one.
3. Add a memory in the current workspace. Enter your rule and set its condition to “when writing weekly reports”. Review the summary and save. Manual entry requires no model call.
4. Open **Topics and archives** to check the scope, facts, and sources. Scribe can recall the rule for future questions about this project.

## Personal rules and the topic directory

Use **Personal rules** for preferences that apply across tasks and stable background information. Include conditions and exceptions in a single line of up to 80 characters. You can edit a rule, move it to the top, remove it, or restore it. Manual edits are protected. Explicit general preferences and stable first-person background can qualify directly. Observed preferences need evidence from at least two independent tasks. Keep one-off requests, project rules, and quotes out of personal rules.

For example, you might say “For weekly client reports, always list risks before progress.” After an eligible task succeeds, the organization model can extract that preference. Once the plugin verifies your wording and promotes the rule, other workspaces in this vault with permission to read personal memory can use the rule text. The original records, directory entries, and sources keep their existing scope. State any project restrictions explicitly. Retrying a task adds no independent support. Withdrawing evidence triggers a fresh eligibility check.

Two independent tasks in different workspaces of the same vault can support one personal preference. For example, you might approve putting the outcome first in client updates in both workspaces. The context, action, order, and exceptions must match. Reworking the same draft or continuing a branch does not provide independent support. “Use a green cover for this project’s handbook” stays local even if you repeat it in several workspaces. An automatically promoted preference is withdrawn when fewer than two independent confirmations remain valid.

**A paraphrase can count as a second confirmation.** For example, you might approve centering a poster’s main title and later praise placing the headline in the middle of a poster. The organization model identifies the situation and action in each task. Scribe Ai checks the complete statement, project restrictions, and sources. The same model then decides whether either instruction would satisfy the other. This works across subjects. A different audience, reversed order, missing step, added exception, or one-way match should keep the two statements separate.

**What does a comparison send?** The selected provider may receive verified personal preference phrases from different workspaces in this vault together, including candidates still under observation. Comparison requests omit workspace paths, records, conversations, and original evidence IDs. Project-specific instructions stay out of personal preference comparisons.

- If the full statement, situation, and action match exactly and identify one valid group, the plugin rechecks its sources and reuses the group. Only independent tasks can add support. Extracting preferences from the new task may still require a model call.
- With at least six eligible prior candidates, the built-in model installed, and **Local semantic search** on, Scribe Ai first finds potential matches on the device. It compares the situation, the action, and the two together. This search uses only eligible personal phrases. It does not search ordinary records from other workspaces or automatically download a model.
- For weak matches or a practice without a statement in a similar script, the organizer may receive **only the new situation and action** to suggest Chinese and English search phrases. These phrases broaden the local search and cannot count as evidence. The organizer compares the original phrases, including other formulations and conflicting actions in each selected group. Protected instructions, identical situations or actions, and other strong clues also trigger review.
- Small sets go straight to comparison. For larger sets, the organizer first screens batches of distinct situations and temporary labels. Incomplete screening answers send the whole batch to individual comparison. If local search is off, the model is missing, vectors are unusable, or the reformulation is invalid, the previous screening and comparison process takes over. A new situation may then send every eligible personal situation in batches.
- Each plugin instance temporarily caches preference vectors and screening decisions in memory. Restarting may require recomputation. A second search adds a model call. Many related or protected entries can increase the work. Batching limits individual requests. Total time and cost can still grow.

Local search can miss related statements. The organizer can also make mistakes. If the wording cannot be verified or the model is unsure, the statements may stay separate. You can also enter a confirmed preference directly in Personal rules.

**Why can a short comparison take so long?** Some models generate many reasoning tokens before returning a short answer. For search reformulation, scene screening, and pairwise comparison, the plugin prefers to turn off extra reasoning when the current connection confirms support. Models that require reasoning or have unknown capabilities keep their existing settings.

**How does the memory model choose reasoning effort?** The plugin checks the evidence and the decision the task calls for, then looks up the levels confirmed for this connection. Both low and medium effort allow reasoning. The cases below require each user statement and archive entry to be at most 80 characters long.

- **Extraction** can use low effort for a single user statement. When the plugin detects a project restriction, a quotation or an exception, it requires at least medium effort to lower the setting.
- **Archive review** requires one user statement with a verbatim claim and quote. Checking against one short entry in the current workspace can use low effort. A possible contradiction, reversed order or a second entry raises the minimum to medium.
- **Review across tasks** covers two short entries in the current workspace, each citing one user statement, with skill suggestions disabled. Identical text, conditions and dates qualify for low effort. Two distinct, explicit conditions call for at least medium. Different details under the same conditions can indicate a conflict or a shared practice, so the usual setting applies.

The plugin chooses the lowest supported level that meets the minimum and is below the usual setting. With medium and high available, a simple task can drop from high to medium. With only low and high available, an exception keeps high effort. The usual setting stays in place if it is already low, the levels or baseline are unknown, capability reports conflict, or you have set the level manually. Turning reasoning off and choosing among effort levels are separate capabilities.

Tasks that need multiple batches, topic maintenance, regular chat and deep recall keep their usual settings. Effort selection never trims evidence, splits a task, includes entries from other workspaces or adds model calls. Time and cost depend on the model, service load and generated output.

To refresh the available levels, open [provider settings](../start/models.md), click **Fetch models**, and save. For local LM Studio, load the model first and refresh again after renaming or reassigning an instance. The plugin uses an alias only when it uniquely identifies an instance on the same connection. A proxy that returns only model names may leave reasoning capabilities unknown.

To change the default order for weekly reports, state the new order and the same conditions explicitly. The organizer can replace the rule when it can verify your wording, the previous version, and which instruction came later. Edit the personal rule directly for an immediate change. Correcting an automatic record withdraws a rule it no longer supports. Renaming the record alone keeps the rule in place.

**Topics and archives** shows a directory and an opening preview. Each line includes a title, a lookup cue, a date, and a topic ID. The archive holds facts and evidence. Topics outside the opening remain searchable. Cold archiving removes the directory entry. You can restore the topic manually or by using its contents again.

Regular and note chats can use personal and conversation memories only. They never inherit the most recent Agent workspace. Sharing a personal entry makes it available to other eligible conversations in this vault. Review the short text before confirming. Plan mode has read-only access. A side chat loads the same memory as its parent chat: personal, this workspace, and the parent chat’s conversation memories. It can query them but cannot write or use deep recall. If the parent chat currently has no memory permission, the side chat loads nothing. Whether a subagent uses memory is decided by the main model when it spawns the subagent; the default is off. Once enabled, the subagent reads the same scope as the spawning task, also read-only.

### Read and maintain topic pages

Select a topic in **Topics and archives** or **Organize & history → Topics**. Both display the same revision. Select the evidence under a statement or event to inspect the underlying memory. Related topics, parents, children and dependencies stay within the current scope. An index can contain only navigation links.

- **Check facts.** Pages favor original statements, conditions and event dates. Checking a paraphrase can require an extra organization model call. If no summary can be verified, you can still read the eligible memories. Unresolved questions indicate missing evidence.
- **Continue reading.** The model can open a topic by ID and use a task-specific continuation ID for longer pages. After a correction, merge, permission change or new task, start again at the topic. Automatic link expansion is off.
- **Edit structure.** Choose a member, a destination or a new title. Preview and confirm a reference, split, merge or rename. Multiple topics can reference the same fact. After a merge the old ID opens the retained page. You can undo the last structural edit while the scope is unchanged. Rejecting a claim withdraws the page and keeps the original records.
- **Choose a layout.** General is the default. Rules, architecture, decisions, debugging, progress and documents change the focus of future organization and the order of information returned to the model. Permissions stay the same.

### Check missing evidence

From a workspace topic choose **Check an indexed document**. Enter a vault path already indexed by the knowledge base, a chunk number and a line number within the chunk. Both numbers start at 1. Preview up to 20 lines locally, with a maximum of 180 characters per line. Previewing makes no model call and saves no memory.

To keep a line, select the retention option, review the excerpt and recipient, then confirm. The line becomes a workspace memory. Permitted chats and organization models may receive that text and its topic. This grants no access to the rest of the file. Changes to the file, path, index, authorization or organization recipient can invalidate the evidence. Review the source again if needed. Forget or purge the underlying memory to remove the saved material. The source file stays intact.

For older conversations, follow the unresolved question in **Organize & history → Topics** to history extraction. Select and confirm a separate batch. Looking up original messages does not authorize extraction.

### Back up before upgrading

Close all plugin instances using the vault and back up both databases in `.scribe-ai/memory-v2/` together. Enabled database pairs upgrade together on the next write. Disabled pairs upgrade when enabled. Existing summaries require fresh verification. Underlying memories and manual settings are retained. Older builds cannot open upgraded pairs. To roll back, close the plugin and restore both original files together. Preserve any later changes separately.

## Look up original messages from other chats

1. After enabling vault memory, open **Settings → Chat originals** in the memory center. Turn on **Search chat originals** and, if needed, **Include archived chats**.
2. On the same settings page, expand **Chat model & sources**. Check the recipient under **Source excerpts for the chat model**, choose **Authorize** and confirm. Search and excerpt access both start off. Permission applies to new tasks.
3. Start a new task in main Agent chat. Try “Find the original wording about the Ink Pine palette in other chats.” Scribe searches user messages and assistant replies in the current workspace by keyword, even if they never became memories. Current-chat search is separate.
4. Deep recall can check adjacent exchanges for corrections. Under **Settings → Deep recall**, authorize the deep model and **Source excerpts for deep recall** separately. Requests involving original messages wait for verification and may incur fees. Revoking excerpt access alone does not stop all deep calls.
5. In **Organize & history → Chat originals**, filter by date, role or content. You can exclude, restore or permanently exclude messages. Permanent exclusion keeps the original conversation.

“How did I describe the Ink Pine palette?” usually needs only a keyword search. For “We changed the palette later. Which version did we settle on?” the main model can request deep recall directly. Check the recipient and material in the approval prompt. You can also ask for keyword search only.

Each result identifies its source so the model can distinguish your words, an assistant's suggestion, and a saved memory summary. Looking up a quote does not save it as a memory.

## See what was sent

Click the counts by a reply or choose an individual request in the delivery view. Tool calls and retries can produce several requests in one task. Pinned text follows history, recalled text goes near the end, and memory tool results are listed separately. When there is no confirmed send, the view shows a preview or an explanation. Changes to permissions, sources, versions, or the recipient can hide old content. The record shows what went into a request. It cannot establish whether the model used it.

The opening defaults to 200 lines and 25,000 UTF-8 bytes. Reading stops at whichever limit is reached first. Both limits include headings, tags, escapes, and the notice about unread lines. Neither limits storage. Personal rules get about a third of the space. The directory can use the rest. Automatic recall has a separate internal budget of about 800 tokens and up to three entries. A workspace can override the two switches.

When the opening is incomplete and Read is available, the model can continue at the first unread line of `.scribe-ai/memory-v2/resident.sqlite`. Only visible rules and directory entries have logical line numbers. Read returns those lines for the current task. SearchMemory can look up a topic ID in detail mode. Permissions and evidence are checked again before reusing a page.

## Control what leaves the device

- Fast retrieval runs locally. Text search works without a local embedding model. The selected text travels with the request to the chat model.
- Side chats and subagents with memory enabled may use a different model than the main chat. Memory is sent to the model each of them actually uses.
- Learning, reconciliation, search reformulation and comparison for personal preferences, consolidation, and topic updates share one memory organization model. The selected provider can receive eligible user excerpts, verified tool results, and relevant records. Background work has no separate authorization step, request quota, or spending cap. Check the endpoint and pricing before selecting a model. Deep recall, source excerpts, and skill suggestions have separate controls.
- **Organize & history** shows suggestions and background work. You can also start a manual run. Only one stage runs at a time per database pair. Updates become due after five changes to a topic or ten idle minutes in a scope. A periodic review is due after a day with evidence from five independent tasks, or after seven days for less active scopes. No changes means no model request. Choose older material separately for a manual history batch. See [usage](../reference/usage.md).
- To turn repeated, verified actions into a proposed new skill, enable **Skill suggestions** separately. Saving requires human review. See [troubleshooting](../reference/troubleshooting.md) for evidence requirements.

## Turn off memory and manage records

Memory is controlled only by the master switch in settings; the chat input has no per-message off switch. In **Settings → Memory · entire vault**, choose **Disable & revoke**. Confirming stops automatic reads and writes for the vault and revokes permissions. Saved memories and budgets stay in place. Content already sent to a model cannot be recalled.

Disabling keeps the record and stops automatic use. Forgetting removes it from active memory. Check any undo options and affected versions before permanent removal. Deleting a memory leaves the original chat intact.

## Rebind after moving a vault or changing your local identity

Back up all of `.scribe-ai/memory-v2/` with the plugin closed. Keep `resident.sqlite` and `archive.sqlite` together. If Scribe requests rebinding after a move, check that the databases match, review the preview, and confirm. Previous permissions and incomplete jobs expire. A single database cannot restore the pair.
