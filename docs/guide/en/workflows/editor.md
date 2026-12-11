[User guide](../README.md) / How-to guides

# Editor, quick actions, and annotations

## Work with selected text

1. Select a passage in the Markdown editor. The selection toolbar can open a conversation, add a comment or remark, or use clipboard and configured actions.
2. Go to **Settings → Scribe Ai → Services → Quick actions** and enable the toolbar. Choose **Add action**, pick a model, and fill in a name and prompt. Group or reorder actions as needed.
3. For a “Shorten to two sentences” action, use a prompt such as “Keep the original facts and tone. Return a two-sentence version.” Running the action sends the prompt and selected text to the chosen model.
4. Read the result. You can edit it, regenerate it, copy it, append it after the selection, replace the selection, or save it as an annotation.
5. If the selection changed or the note closed, select the text again or copy the current result for manual use.

## Enable auto-completion

1. Go to **Settings → Scribe Ai → Services → Auto-completion** and turn on **Enable auto-completion**.
2. Select a completion model. Choose **DeepSeek (native completion)** or a configured text model that has no reasoning mode or can turn reasoning off. For native completion, link a dedicated DeepSeek key or reuse an eligible key from Models.
3. In the editor, write half a sentence and press the default key, Tab, to request a suggestion. Press Tab again to accept it, or Esc to dismiss it. You can change the trigger key.
4. Enable automatic triggering if you want a suggestion after a pause. Completion and automatic triggering start off.

Native fill-in-the-middle completion sends text before and after the cursor and proposes content between them. If you enable heading context, the request can include the note name, headings, and related text. Suggestions may be discarded at unsupported positions, after timeout, or if the document changes. Check recent completions for details.

## Add comments and remarks

1. Select a passage. Choose **Comment** for feedback or **Remark** for context. Each type can have its own color.
2. Write and save a note yourself, or use the AI button to draft it. The drafting model receives the text you entered, the selection, and relevant note text. Above 8 KB, only the section around the selection is sent from the note.

![The annotation editor opens on the selected text. Write the feedback yourself or draft it with AI.](../../../readme/en/annotation-editor.png)

3. Hover over or click a mark to review it. Open **Comments and remarks** from the Scribe Ai ribbon menu to browse annotations and jump to the passage.
4. Under **Services → Comments and remarks**, review **Send annotations with referenced notes**. When enabled, attach the note and ask “Which details do the comments ask me to fill in before publishing?”

Annotations live alongside the note. After a substantial rewrite, the old passage may be hard to locate. Use **Scribe Ai: View annotations whose note is missing** in the command palette if a note moved or is missing.

![After attaching the event draft, the assistant uses its comments to identify the missing registration deadline.](../../../readme/en/annotation-chat.png)

[Watch the full annotation walkthrough](../../../readme/en/annotations.gif) · [Data and outgoing requests](../reference/data.md)
