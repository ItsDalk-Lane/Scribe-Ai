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

### Narrow down a connection failure

1. Go to **Settings → Scribe Ai → Models**, expand the provider, and click the pencil by the model. Check the Base URL and protocol, then click **Test chat connection**.

   ![① Check the Base URL being tested. ② Click Test chat connection. ③ Read the result beside the button. If the server returns HTTP 401 as in this demo, check the selected credentials, access, and endpoint.](../../../readme/en/troubleshoot-test-failure.png)

2. If the chat fails, read the error on the task and run `/warnings` to check recent connection diagnostics. A server rejection can appear on the task itself. If the endpoint cannot be reached, the diagnostic log can show the connection error and its time.

   ![① Check the error on the failed chat turn. Here the server's HTTP 401 appears on the Task failed line.](../../../readme/en/troubleshoot-chat-failure.png)

   ![① Run /warnings to open Diagnostic log. ② Compare the error time and endpoint. ECONNREFUSED indicates that the endpoint refused the connection. Check that the service is running on the expected port.](../../../readme/en/troubleshoot-warnings-panel.png)

3. Run the test again after correcting the connection. Save the settings and send a short message to verify the chat itself.

   ![① Correct the demo endpoint's Base URL. ② Click Test chat connection again. ③ After Connection succeeded appears, save and verify with a short chat message.](../../../readme/en/troubleshoot-test-recovery.png)

## Files, attachments, and editor

- **A source is missing from the answer.** Check the attached references, current workspace, and file version. Ask for a specific path, property, or heading, along with a quote and line number. In a long chat, use `/compact` and restate which sources matter most.
- **PDF or Office analysis fails.** Check **Services → Document analysis** for the selected PDF model or file parsing key. Verify file format and size. Try a small supported file.

  ![① Open Document analysis under Services. ② Check the PDF analysis model. ③ If you use file parsing, check its API key below. Each route uses the model or credentials selected here.](../../../readme/en/troubleshoot-document-settings.png)

- **Image or video is unreadable.** Check input support and the media settings. Local video requires FFmpeg, and remote links must be publicly accessible HTTPS. Check whether file parsing is configured for a supported fallback.
- **Completion does not appear.** Verify that the feature is enabled, the key and model work, and the cursor position supports completion. Check recent completions for timeout, duplicate output, or other reasons.
- **An annotation cannot find its source.** Open **Comments and remarks** to recover the text. Use the missing-note command if the note moved or disappeared.

## Tools, tasks, and automation

| Symptom | What to check |
| --- | --- |
| Agent is waiting on an approval | Expand the card and inspect the operation and recipient. Allow, deny, or give new instructions. For automatic review, clarify and narrow the proposed work |
| Approval succeeded but the file did not change | Open the actual path and inspect `/diff`. If it changed while waiting for approval, read the latest version and prepare a new diff |
| Browser actions are unavailable | Check the [browser mode](../workflows/integrations.md) in main Agent chat. Close unused tabs if background capacity is full. Visible panes and fallback require the Web viewer core plugin. Read the page again after navigation |
| A saved MCP server has no tools | Check that it is enabled, the address or command works, authentication is complete, and the tool is enabled. Regular chat lists eligible read-only services |
| A skill does not appear | Check whether the skill is enabled and manually invocable, whether it is in scope, and whether loading errors appear |
| Subagent is waiting | Review concurrency and check **Manage background assistants** for an approval, question, or review |
| A schedule did not start | Confirm Obsidian and Scribe Ai are running. Check the schedule, time zone, idle threshold, and window. A busy chat can delay a run. Select a new target if the original chat was archived or deleted |
| A lifecycle hook did not run | Check that the rule is enabled and that the event, folder and filters match. Wait for the quiet period, then check Run history and the cooldown. If the hook paused automatically, review the cause before using Reset and enable. [Automation](../workflows/automation.md#lifecycle-hooks) |
| A summary was not written | Check that the action is Update summary, the note has valid properties, any existing `摘要` property is text, and the model is available. A subsequent edit can make an older result stale |
| The knowledge base returns no hits or results become unavailable | Check that **Services → Local knowledge base** is enabled and authorized, indexing has finished, and the scope and exclusions cover the file. Receipts expire when a source changes, is excluded, removed or loses authorization; ask again. When nothing matches or the index is not ready, the reply says so plainly |
| Cannot find chat originals | In the memory center, enable memory under **Settings → Memory · entire vault**, then enable search and excerpts for the chat model. Start a new task, check the workspace, archive and exclusions, and try an exact name. Deep model excerpts need separate permission. See [memory](../workflows/memory-v2.md) |
| Excerpt access or skill suggestions changed unexpectedly | Some earlier development builds also changed **Skill suggestions** when you confirmed excerpt access. After updating, open memory settings and check **Chat model & sources**, **Deep recall** and **Memory organization → Skill suggestions** separately. Updating leaves existing choices in place. Confirm only the permissions you want. |
| Old entries are missing or memory is unavailable after a move | Legacy data stays separate. For existing memory data, preview rebinding if prompted and review permissions. [Back up the full directory](data.md) first |
| Memory offers no skill suggestion or cannot save one | Check the memory organization model and **Skill suggestions**. Verified execution evidence from at least two independent tasks must support the same action and conditions. Multiple messages from one task count once. New skills require human review. Permissions and source versions are checked again before saving |

### Check why an MCP tool list is empty

![① Open MCP in the plugin settings. ② Click the saved server's name to open its configuration and tool list.](../../../readme/en/troubleshoot-mcp-disabled.png)

![① Check the connection status. ② Check Enable server and save any changes. ③ Open Tools. This disabled demo server lists no tools. Once connected, check the individual tool toggles.](../../../readme/en/troubleshoot-mcp-tools.png)

## Report a problem

Record your plugin version, Obsidian version, OS, model, protocol, and the smallest steps that reproduce the problem. Look for relevant information under **Advanced → Data directory → Diagnostic logs**, or in the preview **Model request trace**. Share only the necessary excerpts and remove keys, private paths, and note contents.

![① Under Advanced, use Open folder next to Diagnostic logs and look for records around the time of the issue. ② Note the current plugin version from the same page.](../../../readme/en/troubleshoot-report-details.png)

[Report on GitHub](https://github.com/ItsDalk-Lane/Scribe-Ai/issues) · [Documentation home](../README.md)
