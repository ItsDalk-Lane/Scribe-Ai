[User guide](../README.md) / Reference and troubleshooting

# Usage and model request traces

Open **Usage** from the Scribe Ai ribbon menu. Filter usage by date and model. Use chat-level statistics for one task and the Usage panel for a wider view.

![① Click Scribe Ai in the left ribbon. ② Choose Usage from the icon menu.](../../../readme/en/usage-ribbon.png)

## Read usage trends

1. Under **Date range**, choose Today, Last 24 hours, Last 7 days, or another preset. You can set specific start and end times and let the end time follow the current time.
2. Select **Provider and model**. Then choose **Total tokens**, **Requests**, **Peak day**, or **Cache hit rate**.
3. Use the bar chart or heatmap to see when requests were concentrated. Shift-click to select a range of consecutive days.

![① Filter by date and time. ② Filter by provider or model. ③ Choose a chart metric. The trend and request list follow the active filters. This example uses demo data.](../../../readme/en/usage-overview.png)

| Metric | How to read it |
| --- | --- |
| Total tokens | Sum of reported usage. A token is a unit used by the model service to count processed content |
| Requests | Recorded requests in the selected range. One message can start multiple requests, including retries, summaries, reviews, and subagents |
| Peak day | The date with the highest token total within the range |
| Cache hit rate | Cache reads divided by prompt tokens, using requests that report both values |

Some providers may not report usage for every request. Use the provider's billing records to confirm actual charges.

## Inspect a model request

> Model request traces are in development. The 1.2.2 release includes the usage aggregates above and per-chat usage details.

1. In **Model request trace**, choose **By session** to expand a conversation, or **By request** to find an individual call by time.
2. Check the source and outcome. One task can have main chat, subagent, summary, approval, or attachment analysis calls.

   ![① Select By request to list individual calls. ② Click a row to open that request.](../../../readme/en/usage-request-list.png)

3. Open a record to check available input, output, and tool definitions. Use **Show full input** or **Show only changes**. Check the attempt and send numbers if there was a retry.
4. Verify that the expected model received the request and that the relevant references and tool results were included. Some calls record usage or partial details only.

   ![① The header shows the model, outcome, and reported usage. ② Expand Input to see what was sent. ③ Expand Output to see what the model returned.](../../../readme/en/usage-request-detail.png)

If a response lacked an attachment citation, find the document analysis call and then inspect the main chat input to see whether the result was passed on.

[Connection issues and warnings](troubleshooting.md) · [Logs, storage, and migration](data.md)
