[User guide](../README.md) / Get started

# Quickstart

Use a Markdown note you can send to your model. Create a `Practice` folder with a `Book Club Notes` note and add three decisions and their owners, or copy the [worked example](../workflows/recipes.md). Complete [installation](install.md) and [model setup](models.md) first.

## Ask your first question about a note

1. Open your meeting notes and select the chat bubble in the note header. The regular chat starts with that note attached. Check the model in the composer.
2. Send the following prompt.

   > Turn these notes into three action items. Give each one an owner, a due date, and a supporting quote. Mark missing fields as “Not recorded.”

3. Compare the response with the source and ask a follow-up such as “Where did the second due date come from?”
4. After closing the chat, use **Chat history** in the note header to find it again.

![Regular chat attaches Book Club Notes and turns the decisions in the note into three action items.](../../../readme/en/regular-chat.png)

## Run your first Agent task

1. Select Scribe Ai in the Obsidian ribbon and choose **Open agent chat**.
2. Add the meeting notes as context. Select a text model that can call tools and choose **Ask for approval**.
3. Enter `/plan`, then describe the task. You can also submit the plan and its instructions in one message.

   > /plan Use only the attached meeting notes. Create “Practice/Action Items.md” with checkboxes, the owner and due date of each item, and one source quote per item. Preserve the original notes.

4. Check the plan for the correct inputs, output path, and acceptance criteria. Ask the Agent to add anything missing before execution.

![The proposed plan is ready to review. Check which notes it uses and where the new checklist will be written before choosing Execute plan.](../../../readme/en/plan-review.png)

5. Select **Execute plan**. When the file approval appears, check the destination and proposed content before choosing **Allow**.

![The file approval shows the destination and proposed changes. Green lines show the text that will be added.](../../../readme/en/file-approval.png)

6. Open the generated note and verify each item. Use `/diff` in the Agent chat to see recorded file changes.

![The generated checklist is open in Obsidian. Compare it with the meeting notes to check that ownership, dates, and sources agree.](../../../readme/en/agent-result.png)

[Watch the full English walkthrough](../../../readme/en/agent-plan.gif) · [Download the video walkthrough in Chinese](../../../readme/zh-CN/agent-plan.mp4?raw=true)

## Continue learning

- Mark a passage with a comment or remark. [Editor, quick actions, and annotations](../workflows/editor.md)
- Compare two sources and ask for a quote from each one. [References and attachments](../workflows/attachments.md)
- Reuse the same source notes and skills across chats in a project. [Note projects and workspaces](../workflows/projects.md)
