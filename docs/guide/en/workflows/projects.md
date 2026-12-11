[User guide](../README.md) / How-to guides

# Note projects and workspaces

A note project stores chat defaults for a folder in the vault. A workspace specifies the Agent's working directory and groups its chat history.

## Configure a note folder as a project

> Folder-based note projects are in development. The 1.2.2 release includes the local folder workspaces described below.

1. Right-click a folder in Obsidian's file explorer and choose **Configure Scribe AI project**.
2. Add one existing Markdown note path per line, relative to the vault. You can reference a note from another visible vault folder.
3. Select the skills you want to use. Check that a missing skill is enabled, can be invoked manually, and is in scope for the folder.
4. Set a search folder inside the project. Leaving it blank uses the project folder.
5. Open a note in the project. Select **Start project chat** from the note header or the file explorer context menu.
6. Expand **Current project** to review the folder, references, and skills before you send.

For example, configure a `Product Launch` project with a checklist and glossary, and set its search folder to `Product Launch/Meeting Notes`. Use the project chat to prepare new meeting summaries with those references.

A new chat takes defaults from the closest configured ancestor folder. Existing chats keep their original configuration when you switch notes, reopen history, or change defaults. Start a new chat to use new settings. Execution permissions still control file access.

## Use a local folder as a workspace

1. Open a blank Agent chat. Use its workspace picker to add or select a local folder.
2. Check the name and path. Describe inputs and outputs relative to the selected folder.
3. Find the chat later in that workspace's history group. Changing the workspace configuration preserves the original working directory of existing chats.
4. If a folder was moved or unmounted, an old chat may be read only. Start a new chat in an available folder and reference the previous conclusions if needed.

The chosen folder is the starting point for tool operations. Check permissions for external files, commands, and protected paths. [Permissions and approvals](../reference/permissions.md)

## Save instructions and preferences

- **Custom instructions.** Edit the vault root's `AGENTS.md` from **Personalization**. Use it for naming conventions, preferred formats, and recurring constraints.
- **Folder instructions.** **Trust folder instructions** starts off. When enabled, relevant vault `AGENTS.md` files can be included in model requests. A local workspace can also load project instructions for paths the Agent works on. Review the instructions and their source.
- **Long-term memory.** It starts off. Enable it under **Personalization** to save preferences with your approval. The Agent requests approval to save, edit, or remove a memory. Use **Saved memories → Manage** to view or edit entries directly. Relevant entries can be selected for later tasks.

[Skills and subagents](skills.md) · [Data and outgoing requests](../reference/data.md) · [Chats and history](chats.md)
