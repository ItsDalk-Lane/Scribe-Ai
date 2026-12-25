[User guide](../README.md) / How-to guides

# Novel studio

Each book has its own folder in your Obsidian vault. Write by hand, ask the assistant to work on a passage, or start with several drafts for a step. **Manual edits save to the book. AI suggestions enter the manuscript only when you adopt them.**

## Open your first book

1. In Obsidian desktop, search the command palette for **Open novel studio**, or choose **Novel studio** from the Scribe Ai ribbon menu.
2. Open an existing book on the bookshelf or use **New book**. Try *The Backward Clock* in `Novels/The Backward Clock`. Choose **Create and start writing**. Use a new folder outside any other book.
3. Open step 1, type a sentence, and wait for **Saved**. Click the path below the editor to check the note in Obsidian.

Writing by hand needs no model. To use AI, enable a text model in Scribe Ai settings. Searching the book needs an enabled and authorized local knowledge base. You can write and request drafts before indexing finishes.

Check the scope notice beside the creation button. If the book folder is in scope, background indexing can send even handwritten notes to authorized external extraction or embedding services. Studio searches use local embeddings or visible text. To keep a manuscript local, check knowledge base exclusions, indexing models and the writing model’s endpoint.

Try existing Snowflake projects on a copy first. The bookshelf looks for metadata in the standard Chinese folders. The verified format is Snowflake Method 0.34.0, Simplified Chinese edition 3. An ordinary folder of Markdown notes will not appear as a book.

## Try three ways to write the same story

You can open steps directly and confirm progress separately. Start with one sentence and try a passage edit before drafting a complete step.

### Write by hand

Choose **Write** and enter this in the one-sentence summary.

> Three days before the clock tower is demolished, Lin Zhou, a clockmaker, receives a pocket watch that runs backward.

Add a genre and audience or leave them blank. Separate up to six possible titles with `、`. They occupy separate sections in `10_概述/11_一句话概述.md`. Editing suggestions leaves the book title unchanged.

### Revise a selection

1. Select “receives a pocket watch that runs backward” and choose **Rewrite**. To discuss the premise first, use **Quote in chat** and type a question. Attaching a reference alone sends nothing.
2. Try “Make receiving the watch force an immediate choice. Keep the watch running backward.” Choose **Preview request** and check the target, selection, surrounding text, recipient and references.
3. Choose **Confirm and send**. Compare the result with the original and edit the candidate. Expand **Preview the full text** to check how the passage fits.
4. Adopt the selected change. Only the original selection is replaced. You can also press Esc and return through **Generation history**.

### Draft a whole step from scratch

In step 2, choose **Draft this step**. Instructions are optional. The assistant uses the saved first step to propose an author’s synopsis and a reader-facing book description. You can also start this way in step 1 of an empty book.

Set **Alternatives** to 3 in **Generation settings**. Preview and send, then choose **Compare drafts**. Pick one draft, use **Clear selection**, select just the one-paragraph summary and adopt it. You can write the book description yourself or return to the same card for the remaining fields.

Once you adopt any part of a draft, you can still read or discuss the alternatives. To combine two endings, attach the passages you like, request a fresh draft and review it separately.

## What to write at each step

| Step | Question to settle | Possible AI task | Where it is saved |
| --- | --- | --- | --- |
| 1 One-sentence summary | What does the protagonist want and what might it cost? | Refine the premise, explore ideas or suggest titles | One-sentence summary in `10_概述` |
| 2 One-paragraph summary | Do the opening, turns and ending fit together? | Draft the synopsis and book description separately | One-paragraph summary in `10_概述` |
| 3 Main characters | Why repair the watch? Who might stop Lin? | Develop motivation, goals, conflict and growth | One note per character in `20_角色` |
| 4 Plot synopsis | How does each choice cause the next event? | Expand the causal sequence and adjust pacing | Plot synopsis in `30_大纲` |
| 5 Character synopses | How did Shen Qing experience that night? | Explore backstory and hidden motives | Separate section of the same character note as step 3 |
| 6 Long synopsis | Where do clues appear and pay off? | Develop subplots, clues and misdirection | Long synopsis in `30_大纲` |
| 7 Character profiles | What habits, experiences and speech distinguish each person? | Check voice and traits against earlier details | Separate section of the character note from steps 3 and 5 |
| 8 Scene list | When, where, who is present, who observes and what happens? | Break the outline into events and conflicts | One note per scene in `40_场景` |
| 9 Scene plans | Where do action, dialogue and reversals belong? | Plan beats, dialogue and foreshadowing | Planning section of the scene from step 8 |
| 10 Manuscript | Which chapter or passage brings a scene to life? | Continue, rewrite, describe, expand, brainstorm or critique | One note per chapter in `50_正文` |

You can draft the ending first. **Finish and continue** checks prerequisites. The plot sequence is 1 → 2 → 4 → 6 → 8 → 9 and the character sequence is 3 → 5 → 7. You can skip step 9 and use linked events without their plans. To finish step 10, complete steps 1–8 and finish or skip step 9. Earlier changes can flag later work as **Needs review** while preserving your drafts.

## Link characters, settings and chapters

1. Create Lin Zhou and Shen Qing in step 3. Select their existing notes in steps 5 and 7. Check paths for duplicate names.
2. In **Worldbuilding**, add the stopped tower as a place and the watch as an object. You can create times, places and objects with separate descriptions and longer notes.
3. Create “A letter in the rain” in step 8. Use the field buttons to select Lin as the viewpoint, both characters as participants and the tower as the place. Use **Link settings** for the watch.
4. Use **Link chapters** to choose your draft chapter. In step 10, find the scene under **Link scenes**. A scene can span chapters and a chapter can have many scenes. Both controls edit the same relationships.

**Typing a name creates text only.** Editing linked participants, viewpoint, time or place may remove a link. Check those fields after adopting AI text too. Use the entry buttons to link existing notes.

In a step 8 result, expand **Link scene notes**. Bind selected fields to existing notes and add chapters. Paths distinguish duplicate names. Linking replaces suggested field text with the note name and preserves existing chapter links. For a changed field, choose a new target, explicitly adopt text only, or deselect it. Check links manually after a partial edit.

In steps 9 and 10, a viewpoint name without a linked character blocks automatic use of earlier chapter text and story records. Link the character in step 8 or choose one in generation settings. Omniscient narration still follows chapter order.

Use **Board** to find and reorder items. **Manuscript** lets you edit several chapters continuously while saving each to its own file. Renaming a chapter changes the filename and needs confirmation. For volumes, choose **Move** in **Project files** and supply a volume folder. Check handwritten links elsewhere even after managed links update.

To split a chapter, place the cursor between paragraphs and choose **Split at cursor**. Check the opening and title of the new chapter, then select scenes to move. **Merge next chapter** appends the next chapter, combines scene links and removes its original file. Review story records after either change.

## Use the floating assistant

Drag the **Writing assistant** by its title bar, enlarge or collapse it, and switch or start chats for this book at the top. You can collect references in another step while it is collapsed. Check the target above the composer when you return. Choose **Use current note** to switch chapters and reselect text if needed.

| Goal | Action | Result |
| --- | --- | --- |
| Discuss the premise | Quote “the watch that runs backward” and use **Attach notes**. Ask why Lin would keep repairing it if someone loses a memory every minute it ticks backward. | The reply stays in the book chat and result history for follow-ups |
| Add a sensory detail | Place the cursor after “The tower outside stopped” and request a description | Inserts at the cursor or the end of a selection |
| Edit part of the text | Select words to rewrite, shorten or expand | Replaces the selection on adoption. Without a selection, check whether the preview targets a paragraph or an entire field |
| Continue writing | Place the cursor at the desired starting point and ask to continue | Inserts there or appends to the field if no position was set |
| Find problems first | Use **Check consistency** or **Critique** | Review feedback, then use **Draft a revision** to preview, generate and adopt changes separately |
| Complete several profiles | In step 7 draft the step, choose characters in **Draft scope** and enable **Only fill blank fields** | Each target is listed separately. Unselected characters stay unchanged. Adjust scope if every field is filled |

A whole step covers the selected targets. You can create multiple characters or scenes. Manuscript requests handle one existing or new chapter at a time. **Alternatives** offers one to three versions of the same targets. For three new characters with one draft each, choose three entries and one alternative. Include the name on first adoption and the category for a new worldbuilding entry.

### Check before sending

- **Target.** Review the book, step, entry and field. Check the chapter in continuous editing and distinguish insertion, selection replacement and whole-field updates.
- **Sources.** Inspect the original text, references, links, guidance, confirmed records, search hits and recent messages. Remove optional material you do not need. Check omissions for stale, repeated, out-of-scope or oversized passages. Narrow the selection or number of entries if required material is too long.
- **Recipient.** Check the model and endpoint. An external writing service receives the included instructions, text and references. Tokens measure the length the model processes. Actual cost depends on the service.

A selection discussion shows the original passage and nearby context. For chapter 1 from Lin’s viewpoint, use **Attach notes**, find his profile, select “a shallow cut on his left index finger” and choose **Attach selection**. Profiles and settings with later events may be available only as excerpts. Check the excerpt for spoilers yourself.

### Review a chapter or the whole book

A chapter critique can become a proposed revision for separate adoption. **Review entire book** in step 10 can see later events. Check the preview for complete chapters, partial chapters and supported records. These counts overlap. Check why chapters were omitted. Removing a chapter also removes dependent records and scenes spanning it.

Whole-book feedback is read-only and can be retried. To avoid revealing the ending early, extract advice suitable for the chapter and request a separate rewrite. Expand **Sources and usage** on a history card for transmission status, viewpoint, coverage, time to first response and source versions. Missing cost data does not mean the call was free.

### Search within the book

To find the first mention of the watch, choose **Search this book**, search for “watch”, select passages and preview. A passage already supplied by a scene link may be merged with a hit.

With an authorized local embedding model and a ready index, whole notes eligible for use can participate in hybrid search. Embeddings represent meaning numerically, allowing related phrases to match. For partially visible notes, matching uses text in allowed fields only. External embeddings, an unfinished index or unavailable authorization limit studio search to visible text. With the knowledge base off, attach book references manually.

**Check the writing model separately.** Local search can coexist with an external writing model and with authorized background indexing that sends eligible notes to external services. Turning search off does not remove related material from writing requests. Search exclusions apply to search sources. Inspect manual references, original text and linked fields in the preview.

## Author’s guidance and story records

Use **Author’s guidance** for intent, constraints and voice. Try “Keep the watch’s origin secret in chapter 1. Use limited third person and short sentences.” You can remove guidance from a writing request. Avoid putting the ending in book-wide guidance.

Use **Story records** for verified chapter facts. Adopt manuscript revisions first.

1. In step 10, save “Lin took the watch and locked it in a drawer. Shen did not see.” Extract a story record or choose the chapter in **Story records**.
2. Enter the summary, changes to characters and objects, clues and who knows what. Highlight one continuous passage unique to the chapter and choose **Use selected passage as evidence**. Or use **Extract from chapter** to request a draft based on the chapter alone.
3. Check the evidence. Record that Lin has the watch hidden in a drawer and that Lin knows. Shen’s presence alone does not establish knowledge. Choose **Confirm with evidence** for a manual entry or **Confirm story record** on an AI card.
4. Change viewpoint in the next chapter and preview a request. Steps 9 and 10 limit later material. Earlier records must remain valid and meet viewpoint rules. Scenes spanning future chapters may provide only basic information.
5. Change “took” to “refused” and save. Review the flagged record, replace or extract evidence and confirm it again. Check later chapters yourself. Their text is not rewritten automatically.

### Track facts known to different people

Use a chapter record for shared background. Give secrets separate entries and keep them out of broader summaries and guidance.

1. Select a source chapter in **Story records**. Use **Add a fact** or **Extract a fact with AI** and specify the event. Each confirmation adds one fact and preserves the chapter record.
2. Check the passage, fact and informed characters separately. Select existing characters. Ambiguous names cannot establish identity. Reconfirm after creating a character or when an older record lacks a binding. Use separate records when characters learn a fact in different chapters.
3. **When it happened** can say “a winter night ten years ago.” Chapter order separately controls availability. For evidence in chapter 1, make the fact effective in chapter 2, known to Lin in chapter 3 and expired before chapter 4. An omniscient narrator can use it in chapters 2 and 3, Lin only in 3, and Shen gains no knowledge. Defaults start after the source chapter with no expiry.
4. Links survive chapter renames by identity. Deletion, reordering or invalid evidence can flag a record for review. Check **Affected drafts** in **Project files** or **Story records**. Tracing relies on retained results and adoption records. Handwritten prose has no automatic citation trail.

## Recover results, undo and resolve conflicts

Filter **Generation history** by step or pinned items. You can retry, reject, edit or collapse candidates and inspect sources, versions, model and usage. Stopped, interrupted or invalid results cannot be adopted directly. Check sources again and reselect search hits before retrying.

| Situation | What to do |
| --- | --- |
| Identify AI text | Open **Generation and adoption history** below the note. Compare the candidate and current text. Later edits appear as **Edited since adoption** |
| The draft changed during generation | A changed target blocks direct overwrite. Keep it, regenerate or attach the older candidate for discussion. Compare any changed sources before marking them reviewed |
| Wrong text adopted | Use **Undo adoption** or review the batch in **Changes**. Undo needs a recent recovery snapshot and stops if an affected note has changed |
| Two editors changed a field | Open **Review unsaved text**, compare both versions and copy anything you need. **Use current note**, **Replace with draft** and **Try again** apply to every listed draft |
| A multi-file write stopped | Inspect each file in **Recover changes**. Without external conflicts choose **Resume safely**. **Keep completed changes** ends recovery for that batch. Review remaining drafts, chapter names, order and links. Partial undo retains records for outstanding items |

## Export, back up and disable

- Choose **Export manuscript**, Markdown or TXT, and a new vault path outside book folders such as `Exports/Backward Clock.md`. The export contains the title, chapter names and body in reading order. TXT preserves handwritten markup. Characters, settings, chats and alternatives are omitted.
- Back up the entire book folder. Progress lives in `00_系统` and guidance and confirmed records in `70_工具/75_AI创作`. Keep note properties and paired section markers intact when editing files directly.
- Back up `.scribe-ai/novels/` separately for chats, candidates, recovery drafts and undo records. They can contain manuscript and reference text. Check hidden-file sync. Moving a book to a new path does not move private records with it. Avoid simultaneous edits on two devices.
- **Delete result** clears one card. **Changes → Clear private history** clears this book’s assistant conversations, candidates and undo history. Adopted notes remain. Undo anything you need before clearing history.
- To disable, stop generation, settle drafts and pending writes, wait for **Saved**, close the studio and disable Scribe Ai. The Markdown notes remain readable. Reopen the original path from the bookshelf after enabling the plugin again.

[Workspaces and the knowledge base](projects.md) · [Data and outgoing requests](../reference/data.md)
