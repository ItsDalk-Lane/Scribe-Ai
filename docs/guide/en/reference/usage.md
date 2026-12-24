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

Some providers may not report usage for every request. Use the provider's billing records to confirm actual charges. Hover over the total tokens value to split it by source. Sources are conversations, knowledge base, memory review, quick actions and annotations, and inline completion. Knowledge base extraction and deep retrieval calls count under Knowledge base, not conversations or quick actions. Long-term memory review calls count under **Memory review**, not main conversations, and obey the per-call input limit, up to 1500 output tokens per call, up to 3 attempts including retries, and daily/monthly call limits in long-term memory settings. When a provider reports no price, only calls and tokens are shown; Scribe does not guess a cost. Long-term memory settings show separate current-month and total calls, tokens and reported cost. Embedding calls are not in this model usage ledger. They are metered by the knowledge base's own usage and by the embedding budget.

## Inspect a model request

> In 1.2.4, open **Model request trace** in **Usage** to inspect the input and result of individual model requests.

1. In **Model request trace**, choose **By session** to expand a conversation, or **By request** to find an individual call by time.
2. Check the source and outcome. One task can have main chat, subagent, summary, approval, or attachment analysis calls.

   ![① Select By request to list individual calls. ② Click a row to open that request.](../../../readme/en/usage-request-list.png)

3. Open a record to check available input, output, and tool definitions. Use **Show full input** or **Show only changes**. Check the attempt and send numbers if there was a retry.
4. Verify that the expected model received the request and that the relevant references and tool results were included. Some calls record usage or partial details only. Standalone knowledge traces keep model, outcome, usage and duration metadata only; they do not store document text, extracted summaries or authorization details.

5. For requests with prefix diagnostics, review dispatch outcome (confirmed, empty, failed or cancelled) separately from the last confirmed candidate kept after failures; provider-reported cache reads/writes are separate from local estimates. **Same-content estimate** and **conservative reusable estimate** are shown separately, along with message-layer reuse (reusable, uncertain or unknown); changes to thinking, tool choice, media or structured output are marked uncertain. You can also check the stable prefix boundary, temporary-tail changes, transport (full, thread create/continue and whether the thread was rebuilt), and previous/current cache breakpoints. Matching local bytes does not prove a provider cache hit; use the provider-reported cache reads as the source of truth.

   ![① The header shows the model, outcome, and reported usage. ② Expand Input to see what was sent. ③ Expand Output to see what the model returned.](../../../readme/en/usage-request-detail.png)

If a response lacked an attachment citation, find the document analysis call and then inspect the main chat input to see whether the result was passed on.

[Connection issues and warnings](troubleshooting.md) · [Logs, storage, and migration](data.md)
