[User guide](../README.md) / How-to guides

# Legacy long-term memory

This archived guide describes earlier files and settings. The current plugin no longer runs legacy writes or reviews. Follow [Long-term memory V2](memory-v2.md) to preview legacy data and confirm the entries to import.

Legacy long-term memory stores preferences, decisions and verified approaches. Current versions search chat originals through [memory V2](memory-v2.md) and index documents in the local knowledge base.

Long-term memory is off by default. When enabled, regular chat can use shared preferences and current-workspace decisions as reference, and recall a verified experience when it fits the task. These entries are reference evidence only: they never replace the current user request or grant permission.

## Open the memory center and memory settings

- **In settings:** **Settings → Scribe Ai → Personalization → Long-term memory center** opens the memory center or the long-term memory settings.
- **From the command palette:** search **Scribe Ai** for **Open memory center** and **Open long-term memory settings**. Entries use the active chat workspace when one exists and fall back to the vault root otherwise. Opening the memory center from a chat can locate the matching original conversation source.
- **Memory center sections:** Personal, Project, Experience, Chat originals, Needs confirmation, Cleanup & skills, and Change history manage the real saved entries.

## Memory settings

- **Master switch:** turning long-term memory off stops automatic recall and learning without deleting saved memory files. Turning it off also revokes automatic-learning authorization.
- **Memory folder:** defaults to `Scribe 记忆` inside the vault. You can choose an empty folder or a folder used only for valid memory files. The change is refused when the target folder contains ordinary notes, images, files without the memory marker or other non-memory files, or when any file cannot be read and verified, so ordinary content never disappears from the knowledge base or note indexes. After switching, old memories stay where they are and remain excluded; old in-flight reads, writes, authorizations, history previews, pending reviews and cleanup operations are invalidated immediately. They are not moved or learned again automatically, and every previously configured memory folder stays excluded (up to 100; beyond the limit the switch is refused with an explicit message instead of silently dropping old exclusions).
- **Recall budget and count:** the total budget for resident preferences and project decisions (token estimate; the fixed prefix, headings, separators and overview are counted and the whole output never exceeds the limit; entries that do not fit are omitted whole), and how many verified experiences may be recalled per user message. Preferences and project decisions can be pinned as resident priority and unpinned later; pinned entries are chosen first. Recalled experiences have a separate whole-turn budget (default 2400 tokens, configurable) shared by every temporary memory reminder and capped by the actual remaining context.
- **Automatic learning (review):** an independent switch. Reviews use each task's original model by default, or a fixed review model you select. Changing the review model or receiver revokes the previous authorization and requires confirmation again.
- **Authorization:** the confirmation shows the actual receiver model, sanitized service address (or explains that each task's own model and address are listed per task), per-call input limit, up to 1500 output tokens, up to 3 attempts including retries, and daily and monthly call limits. No review model call happens before you authorize.
- **Limits:** set the UTF-8 byte limit of one review input and the daily and monthly call limits. Reaching a limit skips or pauses work rather than sending more.
- **Pause and resume:** pausing stops queued reviews and clears pending history previews; authorization and switches stay consistent and the preview confirm button is disabled while paused. Resuming continues later and requires a fresh preview before confirming. Failed items can be retried.
- **Cleanup and skills:** two independent switches for automatic memory cleanup and for skill creation or update suggestions. Turning cleanup off and on again preserves your separate skill switch choice instead of forcing it back on. Nothing is applied without your confirmation. Cleanup and review state are isolated by memory folder so visiting an empty folder does not drop drafts in another folder, while global daily/monthly usage is not reset by switching folders.
- **Chat originals** are managed by memory V2. Legacy memory settings cannot grant access to messages.
- **Legacy topic import:** preview old topic files and import them as pending memories only after confirmation.

## What the memory center can do

- **Choose a workspace:** by default you see the current vault or workspace. **Read across workspaces** lets you explicitly pick other workspaces; that view is read-only and only shows active memories from the workspaces you selected. All sections stay read-only in cross-workspace mode and hide edit, disable/restore, confirm, cleanup run, suggestion confirm/ignore, undo merge and history distillation actions. Chat originals default to the current managed workspace; you can expand to other workspaces or cross-workspace scope on demand, and expanded/cross views are read-only with write callbacks blocked too.
- **Search and filter:** search by text and filter by status (all, active, needs confirmation, disabled, invalid or superseded, deleted).
- **Details and sources:** each entry shows its summary, conditions, approach, steps, result, verification, and notes. Sources list conversation, task, or message locations. **View original** reads the original on demand from the committed chat record; if the source changed, was deleted, or is excluded, it says why instead of showing stale text.
- **Create and edit:** create or edit entries with version checks. If another change happened in the meantime, you get a conflict warning and refreshed data instead of a silent overwrite. Saving triggers background cleanup.
- **Status actions:** disable an active entry or restore a disabled one; confirm or reject pending or needs-verification entries. Approval and restore always recheck committed source versions, exclusions and authorization, even when cleanup is disabled; invalid or temporarily unavailable sources cannot be activated. If a pending correction supersedes old memories, its old content and differences are shown before approval. Confirmation freezes and checks every replaced target's version, hash and active state inside the same store transaction; any missing, already superseded or changed target blocks the whole approval and asks you to review the differences again. Unchanged confirmations replace the group atomically and a single undo restores it. Conflicting entries, including real conflicts saved as pending, show a hint to edit or delete them rather than silently choosing one.
- **Open in Obsidian:** each memory is a Markdown note in the vault that you can open directly.
- **Undo:** the top of the memory center can undo the last memory change. Merge undo is described below. Every undo is bound to the specific operation ID and the versions produced by that operation and is checked atomically in the store; if the entry was edited manually during confirmation, a conflict is reported instead of reverting the newer version. Pinning and unpinning are stored in the same Markdown and can be undone.
- **Delete and purge:**
  - **Delete** is a soft delete: the entry stops being recalled but can still be purged later. Original chats remain.
  - **Purge permanently** asks for a separate confirmation. It removes the memory file, hidden copies, undo history, and related cleanup suggestions. It cannot be undone. Original chats remain.
  - Telling chat to “forget” a memory is also a soft delete; permanent removal must be confirmed separately in the memory center.
- **Feedback and cost:** the header shows active, pending, and disabled counts, recall budget and count, automatic-learning status, cleanup status, and separate current-month and total call count, tokens, and reported cost for **Memory review** (cost is shown as unknown when pricing is missing).

## Automatic learning and cost

- With long-term memory, automatic learning, and authorization enabled, only newly completed tasks that explicitly authorized long-term memory enter background review. Old chats are never scanned or uploaded in bulk.
- The review model receives checked short evidence only, such as user wording excerpts and real verified command results. It does not receive whole chats or full tool output. It may propose a preference, decision, or reusable experience. Uncertain, temporary, or conflicting candidates go to **Needs confirmation** for you to approve in the memory center.
- Reviews check the real receiver address, current authorization, source version, original-message exclusions, and deletion state. Changing the receiver, turning the feature off, pausing, or changing sources invalidates in-flight results.
- Review model calls are counted separately as **Memory review** in Usage, not as conversations, knowledge base, or quick actions. They obey the daily, monthly, per-call input and attempt limits. When no pricing is available, Scribe states that cost is unknown and does not guess an amount.
- Recalled experiences appear as a temporary `<memories>` synthetic user message immediately after the matching real user input. They are not written into the chat record, and original chat text is not injected automatically. Under context pressure Scribe first drops low-value items, then distills useful long entries into their existing short conclusions with IDs preserved; when budget returns they can be recalled again. The entries and versions actually delivered with each reminder are saved with the conversation record (never the memory text): after a restart or in later turns the reminder returns unchanged right after the original question, and old questions are not searched again. Removed entries, withdrawn sources, disabled memory or a different recipient stop the replay.

## Distill experience from old chats (history review)

1. Open the **Chat originals** section in the memory center and select **Distill from old chats…**.
2. Choose workspaces and optionally specific chats; leaving chats unchecked previews recent chats in the selected workspaces. Select **Preview** to see per-task available and unavailable tasks, each task's actual receiver model and sanitized address, per-call input limit, remaining daily and monthly calls, and estimated calls, token ceiling and estimated cost cap when pricing is available (explicitly unknown otherwise). The estimate uses the per-call input byte limit as a token ceiling, up to 1500 output tokens per call and up to 3 attempts including retries, instead of dividing bytes by 2.
3. Unchecking tasks, re-previewing after clearing the selection, changing workspaces or chats, or changing the review model or receiver invalidates the preview. Preview again before confirming; clearing the selection and previewing again still lists all selectable tasks with 0 selected, so you can re-check them and preview again without an empty page or automatic select-all. Confirmation is blocked when no eligible task is selected.
4. After confirmation, only the selected tasks enter the review queue. Each task may make up to 3 attempts including retries. Duplicate or already processed tasks, and tasks whose source version changed, was excluded, deleted, or is no longer authorized, are skipped or marked unavailable rather than silently replaced.
5. **Fork origin limit in older chats:** older chats did not save fork origin. Tasks whose source cannot be traced are marked **Unavailable** instead of being guessed.
6. History review sends checked short evidence only and does not inject original text into later chats automatically. Finished experiences appear under **Experience**; uncertain candidates appear under **Needs confirmation**.

## Cleanup, merges, conflicts, and skill suggestions

- After an explicit memory write or review result, **Automatically organize memories** runs background cleanup: only **completely identical** duplicates are merged automatically; highly similar entries with different steps, notes or details stay separate or go to confirmation instead of being auto-merged. Possible conflicts are flagged, multiple experiences may be generalized, and suggestions are created. You can also select **Organize now** or **Recheck sources** under **Cleanup & skills**.
- Each suggestion shows the memories it is based on, independent source count, expiry, and a diff preview. You can:
  - **Confirm and apply:** apply the current draft. If the draft or basis changed after you opened it, Scribe reports a conflict and refreshes instead of overwriting.
  - **Edit draft:** change the title, summary, conditions, approach, steps, failures, result, verification, or notes before confirming. For a skill suggestion you can edit the skill content, create/update mode, and destination.
  - **Ignore:** dismiss the suggestion.
- Applied merges remain visible and can be undone. Undo also checks whether the target memory changed.
- **Skill suggestions** require at least 3 distinct independent successful sources. Confirming a skill suggestion opens the existing skill review dialog with the full draft and diff. The skill is created or updated only after you confirm and save there. On version, name, or destination conflicts, or if you cancel the review, the existing skill stays unchanged.

## Import legacy topics

Legacy Scribe topic files live under `.scribe-ai/memory/`. After upgrading they are **never read or injected into chats automatically**, and they are not deleted.

Under **Long-term memory settings → Legacy topics**, select **Preview legacy topics** to see recognized topics, summaries, workspaces, and update times, and choose which to import. Confirmed imports are saved as **pending** memories for you to review one by one in the memory center; old files stay unchanged. Importing the same content again is skipped, and unrecognized files are counted and skipped.

## Storage, sync, and boundaries

- **Markdown in the vault:** long-term memory is stored as Markdown under the configured memory folder (default `Scribe 记忆/`), split into personal preferences, project decisions, and experiences. You can open it directly in Obsidian. It stores organized summaries, steps, and verification notes, not full user quotes, model requests, or traces.
- **Private data:** memory indexing, versions, undo history, vector cache, and review/cleanup state live in `.scribe-ai/long-term-memory/` (custom memory folders get separate private state files). These may contain old content kept for undo. Exclude `.scribe-ai/` from sync if you want it to stay on this device only.
- **Knowledge base and note index isolation:** the current memory folder, every previously configured memory folder, and the default folder are always excluded from the local knowledge base and ordinary note indexes. This prevents memory content from being sent again or appearing in note search. Switching memory folders rechecks the knowledge index and removes copies left in now-excluded locations.
- **Sync and migration:** memory Markdown follows vault sync or backups; private state and vectors stay under `.scribe-ai/`. Back up hidden folders when moving devices, or sync them separately, and check that sensitive content matches your sync service policy.
- **Purging:** permanent purge removes the memory file, hidden copies, undo history, and related cleanup suggestions, but cannot delete original chats. Delete original conversations separately from chat history if needed.
- For original messages from other chats, see [memory V2](memory-v2.md).
- **Lightweight chat feedback:** chats show compact used, updated, needs-confirmation, disabled, removed and undone feedback; multiple items collapse by default into counts with expandable details. Recall feedback comes from an in-memory index updated only after a request is dispatched (IDs and versions only), review feedback comes from service state, and write feedback comes from tool receipts. Opening or updating a chat never rereads full request traces, bodies or attachments; tool receipts no longer duplicate titles or summaries, and unused items are not shown as used. Single write feedback offers details and safe undo bound to a specific operation ID and versions.

[Workspaces](projects.md) · [Data and outgoing requests](../reference/data.md) · [Usage and model request traces](../reference/usage.md)