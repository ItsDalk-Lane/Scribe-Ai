[User guide](../README.md) / How-to guides

# Chats and history

## Choose a chat

| Chat | Where to open it | When to use it |
| --- | --- | --- |
| Regular chat | Select the chat bubble in a note's header, or select text and choose **Conversation** | Explain a passage, ask about the open note, or analyze attached materials |
| Agent chat | Choose **Open agent chat** from the Scribe Ai ribbon menu | Find files, make a plan, edit notes, assign subtasks, or call external tools |
| Side chat | Run `/side question`, or choose **Ask in side chat** from selected reply text | Explore a related question while keeping the main task in view |

Regular chat can use eligible attachment analysis and read-only MCP tools. Use Agent chat when you need to search a workspace, plan edits, or run tools that can modify files. The main chat panel has header actions to open separate regular or Agent chat tabs.

![① Click the Conversation bubble in the note header to open a regular chat with the note attached. ② The clock icon opens chats associated with the note.](../../../readme/en/chats-note-entry.png)

![① The composer includes Launch Brief. ② After asking when the demo opens, the reply gives the date from the note.](../../../readme/en/chats-note-answer.png)

![① Click Scribe Ai in the left ribbon. ② Choose Open agent chat to enter the panel where you can select a workspace and run tasks.](../../../readme/en/chats-agent-entry.png)

## Send, queue, and steer messages

1. Check the model, references, and working directory before you send. Put the desired output and scope in the same message.
2. A new message can wait in the queue while the Agent is running. To change the current task, choose **Send into current task** on a queued message when available. Tools that have already started can still finish.

   ![① Sending another message during an active task adds an item above the composer. ② Click Send into current task to pass it to the active run.](../../../readme/en/chats-message-queue.png)

3. Edit, delete, or reorder queued messages. If the destination has changed, review the queued message and attachments before sending them to the new model.
4. Select **Stop task** to end the current run. For a resumable task, review the outgoing content and address before selecting **Resume task**.

Press Enter to send and Shift+Enter to add a line. If the Agent shows a question card, choose an answer or add your own and select **Continue**. **Ignore** skips the card and returns to the task.

## Find information in a long conversation

- Use the reply heading navigation to jump between sections.
- Select text in a reply to ask about it. Use a side chat for a narrower question, then copy any useful conclusion back to the main chat.
- Use the reply menu to copy or, when available, branch from that reply. Two chats using the same workspace can still affect the same files.
- Use `/compact` when supported to summarize earlier history for future model requests. The saved conversation remains available to read. Restate any condition that must be carried into the next task.

![① The launch milestones stay visible in the main chat. ② Run /side with a question to read the separate question and answer about the draft in the right pane.](../../../readme/en/chats-side-reply.png)

## Find, archive, and export chats

- Open **Chat history** in the Agent panel to find chats by workspace. For a regular chat opened from a note, also check **Chat history** in the note header.

  ![① Click Chat history in the note header. ② Open a record under This note to return to the saved exchange.](../../../readme/en/chats-note-history.png)

- Under **General**, archiving and permanent deletion have separate confirmation settings. Deleting a chat or workspace with file backups always shows the count and asks for confirmation. Choose **Save backups elsewhere** and select a folder outside the plugin data directory. Check the copies and `index.json`, which lists sizes and original paths available from history. Cancel to keep the chat and its backups.
- Rename frequently used chats. Use **Archived** to find or restore archived entries. Export any conversation you want to read later before deleting it.

  ![① Click the pencil to rename a record. ② Click the archive icon to move it out of the current list. ③ Open Archived to find it again.](../../../readme/en/chats-history-actions.png)

  ![① Archived shows the saved archive. ② The example retains its new title, Launch brief Q&A. ③ Click Unarchive chat to move the record back to the regular list.](../../../readme/en/chats-history-archived.png)

- Run `/export` to save the transcript as a Markdown note. Back up plugin data if you need resumable state on another device.

  ![① Run /export and enter a Markdown note name. ② Click Save to create a readable transcript in the vault.](../../../readme/en/chats-export-dialog.png)

  ![① Open the exported Launch Chat Transcript. ② Read the original question and reply in the body of the Markdown note.](../../../readme/en/chats-export-result.png)

- Run `/clear` to start a new chat. Previously saved messages are available in the old conversation.

[References and attachments](attachments.md) · [Settings and commands](../reference/commands.md) · [Data and outgoing requests](../reference/data.md)
