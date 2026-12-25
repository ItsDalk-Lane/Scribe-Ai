[User guide](../README.md) / Reference and troubleshooting

# Permissions and approvals

An Agent proposes an operation. The plugin checks the target and current execution mode before deciding whether it can run or requires approval. Access to a file, changing it, and sending it to an external service are separate actions.

## Execution modes

Choose a mode in the Agent composer. New installations start with **Ask for approval**. A new chat can inherit the most recently used mode, so check it before sending.

![① Click the shield at the lower left of the composer. ② Choose Ask for approval. When the Agent proposes a write or another operation that needs permission, an approval card appears first.](../../../readme/en/approval-execution-modes.png)

| Mode | What happens | When to use it |
| --- | --- | --- |
| Ask for approval | Reads ordinary files directly. You approve file writes, conversation changes, and commands that need broader access. You can review outgoing data and recipients when an external request asks for approval | First use, sensitive material, or tasks where you want to inspect edits |
| Approve for me | Your selected model reviews proposed writes, chat changes, unshared external reads, and commands that need broader access. This sends operation details and can add requests | Recurring, clearly bounded tasks that can use automatic review |
| Full access | Uses your OS account's permissions, including access to reachable Obsidian settings and private plugin data. Commands run outside the sandbox and can access files and the network | Tasks with an understood scope where you accept the effects |

A sandbox limits what a command can reach. Supported macOS Bash environments can run local read-only commands offline. Writes, broader access, and commands without the applicable sandbox follow the selected mode. On Windows, choose Bash or PowerShell under **General**. Other platforms use Bash.

## Read an approval card

1. Check the operation, target path, or recipient.
2. Expand the diff for an edit. For a new note, review the draft. For commands, read the whole command and its working directory.

   ![① Check the destination of the new note. ② Review the proposed text below it. ③ Click Allow to approve this write once.](../../../readme/en/approval-write-preview.png)

3. **Allow** approves the operation once. You can deny it, or tell the model how to proceed instead.
4. If you choose to allow the operation and switch modes, the next tools and new turns in that chat follow the new mode. If the normal picker is locked, wait for the current task and queued work.
5. If a denied operation appears under `/approve`, inspect it before allowing a single retry. If automatic review lacks enough evidence, clarify the intended scope and resubmit a smaller request.

Approval for access to an outside path applies to the specific operation. Check whether a reference is suitable to send before attaching it to a model request.

### Edit a draft during approval

When an approval card shows **Edit draft**, you can change the proposed Markdown text in the card. The diff below updates as you type. Choose **Save edited draft** to approve the write to the note shown on the card. If the original file changed during approval, read it again and regenerate the edits.

![① Revise the draft and check the updated diff below it. ② Click Save edited draft to write your version to the note shown on the card.](../../../readme/en/approval-edit-draft.png)

## Manage remembered commands

**Always allow this command** can appear on some command approval cards. It matches the exact command and directory, with workspace matching where applicable. A command that invokes a script can have different effects after the script changes.

Use **Advanced → Command permissions → Allowed commands** to remove an entry or clear the list.

## Inspect or recover edits

- Run `/diff` to inspect file changes recorded in the conversation. Open the actual file for its current contents.

  ![① Run /diff and expand the target note. ② Check the lines that were written. The last task here is the one added during approval.](../../../readme/en/approval-diff-result.png)

- Full access provides dedicated backup, delete and restore tools. The delete tool saves and verifies a complete copy, including for large notes. A failed check stops deletion. Obsidian handles ordinary indexed vault files according to its trash settings. Other files may be permanently removed. To restore a file, specify the exact path recorded for the backup. Shell commands have their own deletion behavior.
- Shell commands run independently of the built-in file backup checks. Use an independent copy or version control when recovery matters.

[Agent tasks and plans](../workflows/agent.md) · [Data and outgoing requests](data.md)
