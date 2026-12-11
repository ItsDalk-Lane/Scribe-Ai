[User guide](../README.md) / How-to guides

# Chats and history

## Choose a chat

| Chat | Where to open it | When to use it |
| --- | --- | --- |
| Regular chat | Select the chat bubble in a note's header, or select text and choose **Conversation** | Explain a passage, ask about the open note, or analyze attached materials |
| Agent chat | Choose **Open agent chat** from the Scribe Ai ribbon menu | Find files, make a plan, edit notes, assign subtasks, or call external tools |
| Project chat | In a note under a configured project, choose **Start project chat** in its header | Use a project's default notes, skills, and search folder. This entry is a preview feature |
| Side chat | Run `/side question`, or choose **Ask in side chat** from selected reply text | Explore a related question while keeping the main task in view |

Regular chat can use eligible attachment analysis and read-only MCP tools. Use Agent chat when you need to search a workspace, plan edits, or run tools that can modify files. The main chat panel has header actions to open separate regular or Agent chat tabs.

![Regular chat has Book Club Notes attached. The response turns the decisions in the note into three action items.](../../../readme/en/regular-chat.png)

## Send, queue, and steer messages

1. Check the model, references, and working directory before you send. Put the desired output and scope in the same message.
2. A new message can wait in the queue while the Agent is running. To change the current task, choose **Send into current task** on a queued message when available. Tools that have already started can still finish.
3. Edit, delete, or reorder queued messages. If the destination has changed, review the queued message and attachments before sending them to the new model.
4. Select **Stop task** to end the current run. For a resumable task, review the outgoing content and address before selecting **Resume task**.

Press Enter to send and Shift+Enter to add a line. If the Agent shows a question card, choose an answer or add your own and select **Continue**. **Ignore** skips the card and returns to the task.

## Find information in a long conversation

- Use the reply heading navigation to jump between sections.
- Select text in a reply to ask about it. Use a side chat for a narrower question, then copy any useful conclusion back to the main chat.
- Use the reply menu to copy or, when available, branch from that reply. Two chats using the same workspace can still affect the same files.
- Use `/compact` when supported to summarize earlier history for future model requests. The saved conversation remains available to read. Restate any condition that must be carried into the next task.

## Find, archive, and export chats

- Open **Chat history** in the Agent panel to find chats by workspace. For a regular chat opened from a note, also check **Chat history** in the note header.
- Rename frequently used chats. Use **Archived** to find or restore archived entries. Export any conversation you want to read later before deleting it.
- Run `/export` to save the transcript as a Markdown note. Back up plugin data if you need resumable state on another device.
- Run `/clear` to start a new chat. Previously saved messages are available in the old conversation.

[References and attachments](attachments.md) · [Settings and commands](../reference/commands.md) · [Data and outgoing requests](../reference/data.md)
