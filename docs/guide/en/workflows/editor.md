[User guide](../README.md) / How-to guides

# Editor, quick actions, and annotations

The selection toolbar, comments, remarks, completion, and the **Conversation** and **Chat history** buttons work in Obsidian’s native text editor. This includes files opened by third-party plugins that use the native editor, with any extension or none. In split panes, each editor keeps its own file’s annotations and conversation links.

Starting a conversation from the header adds a reference to the current file, subject to existing permissions and size limits. Chat history groups conversations linked to that file. Scribe Ai uses file names and directories to identify sensitive files such as `.env.local` and private keys. You can still copy text, save local annotations, and browse history. Both automatic and manual completion are disabled for these files. Scribe Ai skips automatic attachment and asks for confirmation before sending.

## Work with selected text

1. Select a passage in the editor. The selection toolbar can open a conversation, add a comment or remark, or use clipboard and configured actions.

   ![① After selecting text, click Shorten to two to open the rewrite result. ② Use the comment icon for feedback. ③ Use the remark icon to add context.](../../../readme/en/editor-selection-actions.png)

2. Go to **Settings → Scribe Ai → Services → Quick actions** and enable the toolbar. Choose **Add action**, pick a model, and fill in a name and prompt. Group or reorder actions as needed.

   ![① Open Services. ② Select Quick actions. ③ Click Add action to open the form for its name, model, and prompt.](../../../readme/en/editor-quick-settings.png)

3. For **Shorten to two**, try “Keep the original facts and tone. Return a two-sentence version.” Running the action sends the prompt and processed selection to the chosen model.

   **Check links before clicking.** In Markdown selections, `[[Note]]`, `[[Note|alias]]` and local Markdown links expand to the full text of readable notes, including one more level of links. If you select `[[A]]` and A links to B which links to C, the model can receive all of A and B. C stays a link. Circular, unresolved or unreadable links stay intact. To send only the visible words, copy them as plain text without links first.
4. Read the result. You can edit it, regenerate it, copy it, append it after the selection, replace the selection, or save it as an annotation.

   ![① Review or edit the rewrite in the result window. ② Click Replace to put it in the original selection. Use Append or Copy to keep the original text.](../../../readme/en/editor-quick-result.png)

5. If the selection changed or the note closed, select the text again or copy the current result for manual use.

## Enable auto-completion

Completion uses the file format and the editor’s language information. It takes note structure into account for Markdown, preserves syntax and indentation for code and configuration files, and falls back to plain text for unknown formats.

1. Go to **Settings → Scribe Ai → Services → Auto-completion** and turn on **Enable auto-completion**.
2. For native DeepSeek completion, link a dedicated DeepSeek key or reuse an eligible key from Models.

3. In the editor, write half a sentence and press the default key, `Tab`, to request a suggestion. Press `Tab` again to accept it, or `Esc` to dismiss it. You can change the trigger key.

### Trigger after a pause and change the completion model

After enabling completion, turn on **Trigger after a 500 ms pause** to get a suggestion when you stop typing. Completion and the pause trigger both start off. To switch **Completion model**, choose a configured text model whose connection has no reasoning mode or has a verified option for turning reasoning off. If you change a custom endpoint, check its available options again under Models.

![① Open Auto-completion in Services. ② Turn it on. ③ Choose the completion model. Native completion shows key and endpoint settings below.](../../../readme/en/editor-completion-settings.png)

Native fill-in-the-middle completion sends text before and after the cursor and proposes content between them. If you enable heading context, the request can include the note name, headings, and related text. Suggestions may be discarded at unsupported positions, after timeout, or if the document changes. Check recent completions for details.

## Add comments and remarks

1. Select a passage. Choose **Comment** for feedback or **Remark** for context. Each type can have its own color.
2. Write the annotation and press `Esc` or click outside the editor to save it. Use the AI button if you want a draft. The drafting model receives the text you entered, the selection, and relevant note text. Above 8 KB, only the section around the selection is sent from the note.

   ![① Write your comment next to the selected passage. ② To generate a draft, enter a short instruction and click the sparkle icon. Saving adds a comment mark by the original text.](../../../readme/en/editor-comment-input.png)

3. Hover over or click a mark to review it. Open **Comments and remarks** from the Scribe Ai ribbon menu to browse annotations and jump to the passage.

   ![① Hover over the comment mark by the passage. ② The card shows the saved feedback.](../../../readme/en/editor-comment-saved.png)

   ![① In Comments and remarks, select a note to see its annotations. ② Click the quoted passage to jump to it in the editor.](../../../readme/en/editor-annotation-browser.png)

4. Under **Services → Comments and remarks**, review **Send annotations with referenced notes**. When enabled, attach the note and ask “Which details do the comments ask me to fill in before publishing?”

Annotations are stored separately. Scribe reads the latest saved copy before writing and merges distinct annotations by ID. If two edits to the same annotation conflict, both versions are kept for review. An edit takes precedence over a simultaneous deletion. If saving fails, keep the window open, check the data directory and retry. After a substantial rewrite, the old passage may be hard to locate. Use **Scribe Ai: View annotations whose note is missing** in the command palette if a note moved or is missing.

[Watch the full annotation walkthrough](../../../readme/en/annotations.gif) · [References and attachments](attachments.md) · [Data and outgoing requests](../reference/data.md)
