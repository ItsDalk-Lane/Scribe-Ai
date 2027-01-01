[User guide](../README.md) / How-to guides

# Memory

Memory is off by default in a new vault. Scribe creates two empty databases on first use. It does not import [legacy data](memory.md) or scan earlier chats automatically. If you already use both databases, [back them up before upgrading](#back-up-before-upgrading).

## Memory settings and your first project rule

Suppose you want the Agent to put conclusions before evidence in weekly reports for just one project.

1. Open the memory center from that project's chat, Personalization in Settings, or the command palette. Check the workspace at the top. Other workspaces open read-only. Return to the relevant workspace to edit its records.
2. Enable memory under **Settings → Memory · entire vault** and confirm. Manual editing and local search work without an organization model. For automatic learning, check the recipient and cost before selecting a memory organization model.
3. Add a memory in the current workspace. Enter your rule and set its condition to “when writing weekly reports”. Review the summary and save. Manual entry requires no model call.
4. Open **Topics and archives** to check the scope, facts, and sources. Scribe can recall the rule for future questions about this project.

## Which tasks can teach Scribe automatically?

Once memory is enabled, automatic learning is limited to authorized tasks that finish successfully in the main Agent chat. Regular chats, planning, executing an approved plan, side chats, subagents and automation do not qualify. To extract information from older conversations, select and confirm a separate batch.

**Eligible tasks can queue before you select an organization model.** Look for **Waiting for model** under **Organize & history**. Once you select a model, Scribe checks permissions and sources again and may send eligible excerpts from queued tasks to that model.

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

**What if Fetch models lists only names?** In [provider settings](../start/models.md), select **Fetch models** and save. On supported official connections, matching catalogs and documentation can supply missing levels and defaults. A list of levels alone cannot establish the default. For local LM Studio, load the model first and refresh after changing instance aliases. Each alias must identify one instance on that connection.

Effort selection runs locally. It sends no test prompts and makes no documentation requests. Matching built-in specifications and bundled offline data remain available if the lookup fails.

To change the default order for weekly reports, state the new order and the same conditions explicitly. The organizer can replace the rule when it can verify your wording, the previous version, and which instruction came later. Edit the personal rule directly for an immediate change. Correcting an automatic record withdraws a rule it no longer supports. Renaming the record alone keeps the rule in place.

**Topics and archives** shows a directory and an opening preview. Each line includes a title, a lookup cue, a date, and a topic ID. The archive holds facts and evidence. Topics outside the opening remain searchable. Cold archiving removes the directory entry. You can restore the topic manually or by using its contents again.

## What each chat can read and write

- **Regular and note chats** can use personal and current conversation memories. They can save entries only for the current conversation. They cannot query memory directly or borrow the most recent Agent workspace.
- **Main Agent chat** can query and write memory on request. Sharing a personal entry makes it available to other eligible conversations in this vault. Review the text before confirming. Plan mode can only read the material supplied automatically.
- **Side chats and subagents** can query personal, workspace and conversation memories within the parent’s permissions. They cannot write, search chat originals or use deep recall. If the parent has no read access, the side chat loads nothing. Subagent memory is off by default. The main model decides whether to enable it when starting a subagent.

## Read and maintain topic pages

Select a topic in **Topics and archives** or **Organize & history → Topics**. Both display the same revision. Select the evidence under a statement or event to inspect the underlying memory. Related topics, parents, children and dependencies stay within the current scope. An index can contain only navigation links.

- **Check facts.** Pages preserve original statements, conditions and event dates. Checking a synthesis can take a separate organization model request that counts toward usage. Only verified statements appear. An empty review retires the previous summary. If all statements fail verification, check the job history for the reason. Independent, eligible memories remain available.
- **Continue reading.** The model can open a topic by ID. Longer results include a continuation ID tied to the task. Retrying an ID returns the same segment. Insufficient space leaves the position unchanged. After the list ends, some members may still have longer text or exceptions. Open the member by ID to check. Start over after a correction, merge, layout change, new task, recipient change or revocation. An index may contain only links. Automatic link expansion is off by default. Check each part of a multi-part question. The model may answer before reaching the end. To check how much it read, open the task delivery record and review the items and estimated tokens delivered for each topic. Retries count only once per topic within a task.
- **Edit structure.** Use IDs to distinguish topics with the same name. Select members and a destination, preview the changes and confirm a rename, reference, split or merge. A split can move multiple primary members. A split suggestion requires the same subtopic in two consecutive maintenance batches and an additional independent source in the second batch. Repeating a batch, reusing a former name kept by a user or matching an existing page does not trigger a new suggestion. Several pages can reference one fact. After a merge, the old topic ID opens the retained page and old continuation IDs expire. Undo checks the affected topics and links. Changes to unrelated pages remain intact. Rejecting a claim withdraws the page and preserves its underlying records. The preview shows member counts, manual protections, conflicts, usage counts, link changes and redirects. Review a suggestion before removing a redundant link between pages with an explicit hierarchy. Manual links are protected. If two pages each have an independent fact that explicitly names the same new object, you may see **Create a shared page**. Confirming it adds references to both records and leaves their primary pages unchanged.
- **Choose a layout.** General is the default. Choose Rules, Architecture, Decisions, Debugging, Progress or Documents to change reading order. Changing the layout alone makes no model call and grants no additional access. **Rebuild pending** means the page was last written for another purpose or has yet to be written. Check the organization model and budget before using **Rebuild topic and organize**. If the only evidence is a proposal, you still cannot tell whether anyone adopted it. An estimated delivery date or an unverified fix does not establish completion.

### Check missing evidence

In an editable workspace topic, choose **Check an indexed document**. An index-only page cannot be used for this check. Enter an indexed vault path, a chunk number and a line number within that chunk. Both numbers start at 1. Choose up to 20 lines of at most 180 characters each. Select each location only once.

Use **Local preview** to read the lines. To find identical lines, leave the option to keep them off, select at least two locations and choose **Compare these lines locally**. Both actions run locally without model calls or saving memories. Cancel the batch or collapse the document check to clear the preview.

For a one-time check, leave the option to keep the lines off. Choose **Preview one-time model review**, check the selection, destination and budget, then choose **Confirm and send once**. The preview is valid for five minutes and permits one request of up to 24,576 bytes and 1,024 output tokens. The request stops after 90 seconds or when the preview expires, whichever comes first. The organization model receives the selected lines, anonymized locations and instructions. The plugin adds no vault paths or chat history. Anything in the lines themselves is still sent. The result lists verbatim matches by their position in this batch. Use the preview to find the file, chunk and line number in the original. It does not create memories or close questions. You can cancel, but a request already sent may incur charges and cannot be recalled. Preview again after an interruption. Model reasoning may use up the output limit. If this happens, no partial result is saved and the plugin will not retry automatically. Select fewer lines or check the model settings before previewing again.

To keep material, review the selected lines, workspace, topic, chat model, organization model and any configured deep search recipient. Confirm to save those lines in the current workspace. Each later use still requires its own permissions. Access covers only the selection. Saved document lines cannot be edited directly or turned into personal rules. For exact quotations, the model is instructed to search for the record first, then check the original at the location attached to that record. Access still depends on current permissions. Review the wording, punctuation and spacing. Renewing approval invalidates earlier references. To allow local embeddings for these lines, check the separate option and review the model and dimensions. A model change requires fresh approval. If a line becomes unavailable or a recipient changes before confirmation, preview the entire batch again.

Pausing the index suspends use of its evidence. After resuming, the original permission and excerpt must still pass verification. Confirming the same line again keeps one copy. Edits, moves, exclusions, revocation and recipient changes can invalidate approval. Restoring old settings cannot renew a revoked permission. After a move, deletion or index rebuild, the same path and text may require fresh approval. Forget or purge the underlying memory to remove a saved excerpt. The source file stays intact.

When a supported question remains open, use **Organize & history → Topics → Choose chats for extraction**. Select and confirm the conversation and task batch separately. Looking up original messages does not authorize extraction. A local document preview leaves the question open. When an eligible user message mentions both the topic and the missing field, the preview suggests a chat, a task and a UTC date if available. Choosing one narrows the batch and requires a fresh preview before you can authorize it once. Canceling invalidates the approval. Branches that reuse the same task version count as one source for extraction. Trace current links between questions, batches and records on the topic and in memory details. If extraction leaves an unresolved conflict, select **Pending conflict** under the question’s history batch to inspect the record. The link appears only while the original message is authorized and the record version is unchanged. The question stays open until an answer is confirmed.

### Back up before upgrading

Close all plugin instances using the vault and back up both databases in `.scribe-ai/memory-v2/` together. Enabled pairs at schema 7 or 8 upgrade to 9 together on the first write. Disabled pairs upgrade when enabled. Read-only queries do not initiate the upgrade. Existing summaries need fresh verification. If an edit preview expires during the upgrade, refresh the topic and preview again. If either file is missing or versions disagree, preserve both files and stop writes.

Older builds cannot safely use the upgraded pair. Verify the pair identity, shared publication sequence and backup integrity before considering a rollback. Only proceed if there have been no changes to records, permissions, forgetting or deletion since the upgrade. Close all instances, preserve the new directory, restore both files from the same backup and check them with the matching older build. If anything changed or you cannot verify this, keep the new pair. Restoring an old backup could reinstate revoked material. Never replace just one file.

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

When the opening is incomplete and file reading is available, the model can continue at the first unread line of `.scribe-ai/memory-v2/resident.sqlite`. Only visible rules and directory entries have logical line numbers. The read tool returns only the lines visible to the current task. The model can then query a topic by ID to retrieve details. Permissions and evidence are checked again before reusing a page.

## Control what leaves the device

- Fast retrieval runs locally. Text search works without a local embedding model. The selected text travels with the request to the chat model.
- Side chats and subagents with memory enabled may use a different model than the main chat. Memory is sent to the model each of them actually uses.
- Learning, reconciliation, search reformulation and comparison for personal preferences, consolidation, and topic updates share one memory organization model. The selected provider can receive eligible user excerpts, verified tool results, and relevant records. Background work has no separate authorization step, request quota, or spending cap. Check the endpoint and pricing before selecting a model. Deep recall, source excerpts, and skill suggestions have separate controls.
- **Organize & history** shows suggestions and background work. You can also start a manual run. Only one stage runs at a time per database pair. Updates become due after five eligible changes to a topic or ten minutes after its latest change. A periodic review is due after a day with evidence from five independent tasks, or after seven days for less active scopes. No changes means no model request. Choose older material separately for a manual history batch. See [usage](../reference/usage.md).
- To turn repeated, verified actions into a proposed new skill, enable **Skill suggestions** separately. Saving requires human review. See [troubleshooting](../reference/troubleshooting.md) for evidence requirements.

## Turn off memory and manage records

Memory is controlled only by the master switch in settings; the chat input has no per-message off switch. In **Settings → Memory · entire vault**, choose **Disable & revoke**. Confirming stops automatic reads and writes for the vault and revokes permissions. Saved memories and budgets stay in place. Content already sent to a model cannot be recalled.

Disabling keeps the record and stops automatic use. Forgetting removes it from active memory. Check any undo options and affected versions before permanent removal. Deleting a memory leaves the original chat intact.

## Rebind after moving a vault or changing your local identity

Back up all of `.scribe-ai/memory-v2/` with the plugin closed. Keep `resident.sqlite` and `archive.sqlite` together. If Scribe requests rebinding after a move, check that the databases match, review the preview, and confirm. Previous permissions and incomplete jobs expire. A single database cannot restore the pair.
