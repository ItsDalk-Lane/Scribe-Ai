[User guide](../README.md) / How-to guides

# Automation

Open **Automation** from the Scribe Ai ribbon menu. Tasks are scheduled while the local Obsidian app and plugin are active. Consider sleep, app closure, and plugin disablement when choosing a schedule.

> Automation is in development. The 1.2.2 release does not include this panel. Note summaries are a separate trigger type in preview builds.

## Choose a trigger

| Trigger | When it runs | Example |
| --- | --- | --- |
| Scheduled | At a time, on weekdays, weekly, monthly, at an interval, once, or on a custom schedule | Summarize updated notes every Friday |
| Idle | No keyboard or mouse activity in Obsidian for the specified duration, within the configured window, with no active conversation | Check an inbox after 15 idle minutes in the evening |
| Note summary | A Markdown note is created or changed in a selected vault folder or its subfolders | Put a one-sentence summary in a meeting note's `摘要` property |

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

## Update note summaries on save

1. Choose **Update note summaries on save**, select a vault folder, and set the instructions and model.
2. Save the rule and create or edit a sample note in the folder. After it saves and the model returns, check the `摘要` text property, whose name means “Summary”.
3. The model receives the note body. The rule can add a property block if one is missing and update an existing summary.
4. If several enabled rules overlap, the nearest folder wins. A change to the note during generation can cause the earlier result to be discarded or reported as unwritten. Existing notes enter the queue after a qualifying edit.

## Read and manage run history

Open a task to inspect its status, times, reported usage, errors, and associated chat or note. Pause a rule to stop future starts. A canceled one-time idle task can be queued again if that action is shown. Deleting a task removes its run history. Generated chats and previously written note content remain in the vault.

[Worked example](recipes.md) · [Troubleshoot automation](../reference/troubleshooting.md) · [Usage and model request traces](../reference/usage.md)
