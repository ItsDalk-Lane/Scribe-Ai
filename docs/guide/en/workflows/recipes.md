[User guide](../README.md) / How-to guides

# Worked examples

Use public or practice notes for these exercises. Each example includes a prompt, an expected result, and a way to verify the output.

## Turn book club notes into an action list

Create `Practice/Book Club Notes.md` and paste this text.

```markdown
# Book Club Notes

- Lin Yue will publish the registration form by December 18.
- Zhang Chuan will prepare the venue materials. No due date was set.
- Choose the next book by December 20. An owner has yet to be assigned.
```

Open regular chat with the note attached and send:

> Turn these notes into a table with one task per row. Include an owner, a due date, and a quote. Use “Not recorded” for missing values.

**Expected result.** Lin Yue owns the registration form and its due date is December 18. The remaining rows each have a missing field. Check that the model preserved those gaps.

To create a file, open Agent chat and attach the same note. Use `/plan` to ask for three checkboxes in `Practice/Action Items.md`. Review and execute the plan. Confirm the output path and check the original note. Use `/diff` to check recorded edits.

![After completion, open the generated Markdown checklist from the conversation and inspect the file in the editor.](../../../readme/en/agent-result.png)

## Verify a release date across two notes

Create `Release/Requirements.md` with “The initial plan was to release on December 18.” Create `Release/Review Decision.md` with “This review moves the release date to December 21.” Attach both to one Agent chat and send:

> List both dates with the full note path, line number, and exact quotation. Explain which date was a proposal and which was decided. Identify anything the notes do not establish.

**Expected result.** The table should preserve both dates and cite the plan and the decision separately. If you edit the decision to December 22, distinguish a question about the earlier answer from a request to read the updated file. Verify the source and version when they differ. [References and attachments](attachments.md)

## Find what a draft is missing with comments

1. Write a practice event announcement with a registration method and no deadline.
2. Select the registration paragraph. Add “Add the registration deadline before publishing” as a comment and “Use the form shared in the group” as a remark.
3. Enable **Send annotations with referenced notes**, attach the note, and send:

   > List what needs to be filled in before publishing. Say which details come from comments and which come from remarks. Mark the date as unconfirmed if it is missing.

**Expected result.** The assistant should flag the deadline and preserve the registration method as background. From **Comments and remarks**, open the corresponding annotation to verify the source passage.

![The chat uses comments attached to the event draft to identify the missing registration deadline.](../../../readme/en/annotation-chat.png)

## Test a weekly summary without writing files

In a preview build with Automation, create a scheduled task for Fridays at 17:00 and choose **Approve for me**. Use this prompt:

> Read notes updated this week under “Weekly Reports.” List completed work, next actions, and the note path for each item. Leave the result in the chat.

Save the task and choose **Run now**. Open the output conversation from the run history and check that the cited paths belong to the folder you specified. Verify the next run and time zone. For an empty folder, ask the task to report that it found no matches. [Automation](automation.md)
