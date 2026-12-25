[User guide](../README.md) / How-to guides

# Automation

Open **Automation** from the Scribe Ai ribbon menu. Tasks are scheduled while the local Obsidian app and plugin are active. Consider sleep, app closure, and plugin disablement when choosing a schedule.

> If Automation is missing from the ribbon menu, check your installed version under **Settings → Scribe Ai → Advanced**.

## Choose a trigger

| Trigger | When it runs | Example |
| --- | --- | --- |
| Scheduled | At a time, on weekdays, weekly, monthly, at an interval, once, or on a custom schedule | Summarize updated notes every Friday |
| Idle | No keyboard or mouse activity in Obsidian for the specified duration, within the configured window, with no active conversation | Check an inbox after 15 idle minutes in the evening |
| Lifecycle hook | A vault file is created, modified, deleted or renamed, or an Agent turn ends | Update a meeting note's `摘要` property when it saves |

## Create a scheduled or idle task

1. Click **Add** in Automation and choose **Scheduled task** or **Idle task**. You can also start from a template or use **Describe in chat** to draft the rule before reviewing it.

   ![① Click Add on the Automation page. ② Choose Scheduled task to open the rule editor.](../../../readme/en/automation-add-task.png)

2. Enter a task name and instructions for the Agent, then set the trigger. Scheduled tasks can use the system time zone or UTC. Custom schedules accept five-field Cron such as `0 17 * * 5` for Friday at 17:00, or one iCalendar RRULE at minute precision. Idle tasks have an inactivity threshold, a time window, and a once or daily repeat.
3. Choose where results appear. **Start a new chat each time** keeps runs separate. **Reuse the same chat** keeps a running record. **Continue in a specific chat** appends to an eligible Agent chat you select.
4. Select a model and execution mode. Scheduled and idle tasks use **Approve for me** or **Full access**. Check the files and external tools the task can reach. [Permissions and approvals](../reference/permissions.md)
5. Check the next run and select **Create**. Your task appears in the list.

   ![① Enter the task description. ② Check the next run shown in the editor. ③ Click Create to add the task to the list.](../../../readme/en/automation-schedule.png)

6. Open the scheduled task and choose **Run now**, then check **Run history**. Running an active one-time task early consumes that run.

   ![① Run the task now. ② Open Run history and wait for Succeeded. ③ Click View conversation to read the actual output.](../../../readme/en/automation-run-history.png)

> Read notes updated this week in “Weekly Reports”. Summarize completed work and follow-up items with each source path. Leave the output in the chat.

Missed scheduled times are combined when the app resumes. If the previous run started but did not finish saving a result before the app closed, the run is marked interrupted. Check the run history for what happened.

## Lifecycle hooks

> This workflow applies to builds that show **Lifecycle hook** in the **Add** menu.

A lifecycle hook runs a rule in response to an event. For example, use a hook to keep summaries up to date in a Meeting Notes folder.

### Update note summaries on save

1. Choose **Automation → Add → Lifecycle hook** and enter a name such as “Meeting note summary.”
2. Keep **File modified** and **Update summary** selected. Set **Watched folder** to Meeting Notes, check the model, and click **Create**. The folder includes its subfolders. An empty field watches the whole vault.

   ![① Select File modified. ② Set the watched folder. ③ Select Update summary. ④ Click Create, then resume the hook in its task details.](../../../readme/en/automation-hook-create.png)

3. New hooks are paused. Open the task and click the **Resume** play icon at the top right. Edit a Markdown note in the watched folder and wait for the change to save and the quiet period to elapse.
4. Open **Run history** and check that the run for that note says **Succeeded**. In the note's Properties, check the `摘要` field. **Update summary** changes only this property.

   ![① Click Run history. ② Check the trigger and note path in the successful run.](../../../readme/en/automation-hook-result.png)

   ![① Return to the note. Find the new summary in the 摘要 field under Properties.](../../../readme/en/automation-hook-note.png)

You can also ask in a vault Agent chat, “Create a lifecycle hook that updates the summary whenever I edit a note in Meeting Notes.” Review the trigger and model in the prefilled form. After creating the hook, resume it from Automation.

### Choose an action and narrow its scope

| Action | Result |
| --- | --- |
| Update summary | Send the note body to the selected model and update its one-sentence `摘要` property. |
| Rewrite note | Replace the full Markdown file using the prompt. The write is discarded if the note changed during generation. |
| Run Obsidian command | Dispatch a registered command, optionally opening the triggering file first. |
| Run Agent task | Run a prompt in the background. Choose a model and permission mode, and search for and select skills under **Advanced options → Skills**. Set an optional vault output path or read the response in run history. |

In advanced options, add a **Path pattern** such as `Meeting Notes/**.md` for Markdown files in the folder and its subfolders. `*` matches within a path segment, and `**` can span multiple segments. Enter **Note properties** using YAML, the key-value format for note properties. For example, use `status: ready`. When you enter multiple properties, every one must match.

For file events, rewrite and Agent task prompts can use `{{filePath}}`, `{{fileName}}`, `{{oldPath}}`, and `{{trigger}}`. Renames and moves match the new path. Pass the previous path in the prompt with `{{oldPath}}`. For deletions, use a command or Agent task that works with the deleted path. There is no source note left to summarize or rewrite.

**Agent turn ended** accepts command and Agent task actions for interactive Agent chats. An Agent task can use the turn outcome, number of merged turns, tool call count, session title, user message, and trigger. The editor lists the available variables.

### Check the original and draft

Before replacing a note, Scribe saves the original and reads it back to verify the copy. A failed check stops the write. Scribe saves a draft for review when the new body is shorter than 60% of the original after excluding properties and whitespace, or when the original properties disappear or become unreadable. Open the folder from the run history to find the original path in `source.json`, the original in `original.md` and any draft in `draft.md`. Save the current note before copying the original back to its recorded path.

### Limit how often a hook runs

File-triggered Agent tasks default to 12 starts per hour. Existing explicit limits still apply. Use 0 to remove the hourly limit. A rule skips output files marked with its own ID. Other matching rules can still process them.

By default, a hook waits for five seconds of quiet and applies a 30-second cooldown from each start on the same file. In advanced options, adjust these timings and set an hourly limit. A hook pauses after three consecutive failures or when triggered again after five starts in one minute. Check the history and the scope, then use **Reset and enable** to resume. Existing summary rules retain their folder, model, instructions, enabled state, and triggers for files created, modified, or moved into the folder.

## Read and manage run history

Open a task to inspect its status, times, reported usage, errors, and associated chat or note. Pause a rule to stop future starts. A canceled one-time idle task can be queued again if that action is shown. Deleting a task removes its run history. Generated chats and previously written note content remain in the vault.

[Worked example](recipes.md) · [Troubleshoot automation](../reference/troubleshooting.md) · [Usage and model request traces](../reference/usage.md)
