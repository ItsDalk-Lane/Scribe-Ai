[User guide](../README.md) / How-to guides

# Workspaces

A workspace specifies the Agent's working directory and groups its chat history.

## Use a local folder as a workspace

1. Open a blank Agent chat. Select the workspace name beside the folder icon at the bottom of the composer. Pick an existing workspace or select **Create workspace**.

   ![① Open the workspace picker in the composer. ② Select Create workspace to add a project folder for the first time.](../../../readme/en/workspace-picker.png)

2. Select **Choose folder** or drop a folder onto the dialog. Check the folder name and select **Create workspace**.

   ![① Check the chosen folder. ② Create workspace selects the new directory for this blank chat.](../../../readme/en/workspace-create.png)

3. Check that the composer shows the new workspace before sending. Describe input and output paths relative to it. The conversation header also shows the active workspace path.

   ![① The composer still shows Product Launch after the message is sent. The General workspace line above the conversation displays its actual folder.](../../../readme/en/workspace-ready.png)

4. Find the conversation later in the workspace's history group. Existing conversations keep their original working directory. If it becomes unavailable, create a new chat in an available workspace and attach the previous conclusions if needed.

The chosen folder is the starting point for tool operations. Check permissions for external files, commands, and protected paths. [Permissions and approvals](../reference/permissions.md)

## Save instructions and preferences

- **Custom instructions.** Edit the vault root's `AGENTS.md` from **Personalization**. Use it for naming conventions, preferred formats, and recurring constraints.
- **Folder instructions.** **Trust folder instructions** starts off. When enabled, relevant vault `AGENTS.md` files can be included in model requests. A local workspace can also load project instructions for paths the Agent works on. Review the instructions and their source.
- **Long-term memory.** It starts off. Enable it under **Personalization** to save preferences with your approval. The Agent requests approval to save, edit, or remove a memory. Use **Saved memories → Manage** to view or edit entries directly. Relevant entries can be selected for later tasks.

[Skills and subagents](skills.md) · [Data and outgoing requests](../reference/data.md) · [Chats and history](chats.md)
