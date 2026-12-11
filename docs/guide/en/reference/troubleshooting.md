[User guide](../README.md) / Reference and troubleshooting

# Troubleshooting

Record when the issue happened, which model you chose, and where you started the chat. Identify whether a request failed to send, the connection failed, or the result differed from what you expected.

## Installation, models, and networking

| Symptom | What to check |
| --- | --- |
| Scribe Ai is missing | Use Obsidian desktop 1.11.4 or later and enable community plugins. For manual installation, check that all three release files are in the plugin directory, then refresh the list |
| No model is available | Enable the provider under Models, link any necessary credentials, and add a text model. Media models appear in the applicable settings |
| Fetch models fails | Check the network, Base URL, protocol, and credentials. If the service is working but offers no list, enter its model ID manually |
| Connection test or chat fails | Check the key, provider login, quota, and proxy. Open `/warnings` and test a short message |
| Chat answers, but tools are missing | Use Agent chat and verify that both the model and connection protocol support tool calling |
| A resumed or queued message shows a different destination | Compare the previous and current model addresses. Confirm that the attached material can go to the new destination before continuing |

## Files, attachments, and editor

- **A source is missing from the answer.** Check the references, project scope, and file version. Ask for a specific path, property, or heading, along with a quote and line number.
- **PDF or Office analysis fails.** Check **Services → Document analysis** for the selected PDF model or file parsing key. Verify file format and size. Try a small supported file.
- **Image or video is unreadable.** Check input support and the media settings. Local video requires FFmpeg, and remote links must be publicly accessible HTTPS. Check whether file parsing is configured for a supported fallback.
- **Completion does not appear.** Verify that the feature is enabled, the key and model work, and the cursor position supports completion. Check recent completions for timeout, duplicate output, or other reasons.
- **An annotation cannot find its source.** Open **Comments and remarks** to recover the text. Use the missing-note command if the note moved or disappeared.

## Tools, tasks, and automation

| Symptom | What to check |
| --- | --- |
| Agent is waiting on an approval | Expand the card and inspect the operation and recipient. Allow, deny, or give new instructions. For automatic review, clarify and narrow the proposed work |
| Approval succeeded but the file did not change | Open the actual path and inspect `/diff`. If it changed while waiting for approval, read the latest version and prepare a new diff |
| Web viewer operation is unavailable | In a preview build with Agent browsing, enable Obsidian's Web viewer core plugin and use the main Agent chat. Ask the Agent to inspect the current tab again after navigation |
| A saved MCP server has no tools | Check that it is enabled, the address or command works, authentication is complete, and the tool is enabled. Regular chat lists eligible read-only services |
| A skill does not appear | Check whether the skill is enabled and manually invocable, whether it is in scope, and whether loading errors appear |
| Subagent is waiting | Review concurrency and check **Manage background assistants** for an approval, question, or review |
| A schedule did not start | In a preview build with Automation, confirm Obsidian and Scribe Ai are running. Check the schedule, time zone, idle threshold, and window. A busy chat can delay a run. Select a new target if the original chat was archived or deleted |
| A summary was not written | Check the folder, whether the note was edited after enabling the rule, and whether its existing `摘要` property is text. A subsequent edit can make an older result stale |

## Report a problem

Record your plugin version, Obsidian version, OS, model, protocol, and the smallest steps that reproduce the problem. Look for relevant information under **Advanced → Data directory → App logs**, or in the preview **Model request trace**. Share only the necessary excerpts and remove keys, private paths, and note contents.

[Report on GitHub](https://github.com/ItsDalk-Lane/Scribe-Ai/issues) · [Documentation home](../README.md)
