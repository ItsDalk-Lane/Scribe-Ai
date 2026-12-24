[User guide](../README.md) / How-to guides

# Web search, browser, and MCP

Web search finds public sources. Obsidian's Web viewer can read an open page in builds with Agent browsing. MCP connects tools provided by another program or service. Each route has its own connection and permissions.

## Set up web search

1. Go to **Settings → Scribe Ai → Services → Web search**.
2. Enable search and select Zhipu Coding Plan, DeepSeek, Exa, or Tavily. Link any required credentials. DeepSeek can receive an optional localization IP.
3. Select **Test** to send a public sample query and see how many results were returned.
4. In Agent chat with tool support, ask for a search with links. For example, “Find the official Obsidian guide to date properties and give me the format and source.”
5. In **Ask for approval**, check the query and destination. The original question can also appear on the card.

You can configure result count and snippet length. A configured DeepSeek search connection can also fetch the text of a particular page. Open the original source when you need an exact quote.

With a snippet limit enabled, the initial snippet budget is 6,000 characters for general research and 1,600 for most page navigation and extraction tasks. Longer results show excerpts with source metadata and links in the original order. During the same task, the Agent can supply the original query and `expand` with one to five result numbers, starting at 1, to read the retrieved snippets locally. The last three shortened searches are available. Changes to search settings or credentials may require a new search. Expanding a snippet makes no network request and does not verify the source page.

### Search from regular chat

With a model that supports tools, ask a regular chat a question that needs a public source, such as “How does the official Obsidian documentation define list properties? Include a link.” The model can answer directly if the available material is enough. When it needs to search, it starts with one query using the built-in service configured above, then reviews the results before searching again.

If built-in search is unavailable, fails, or returns no results, regular chat can use an enabled read-only MCP web search tool that meets its permission requirements. To diagnose search failures, test the built-in service under **Services → Web search** and check the fallback tool under **MCP → Tools**.

## Read a page in Obsidian's Web viewer

> This section requires a build with Agent actions in Obsidian's Web viewer. For other builds, see the web search and page-fetching options above.

1. In Obsidian, turn on **Settings → Core plugins → Web viewer**.
2. In the main Agent chat, provide an address or identify an open tab and say what to inspect.
3. Try “Read this public help page and list its headings and key details. Give the page address.” You can also specify a local HTML preview in your workspace.
4. To open a link or interact with a page, check the execution mode. If the tab navigated or a control changed, ask the Agent to inspect the page again.

A screenshot from the Web viewer can be used by a model with image input. Logins and page changes can affect what is readable. Set a clear boundary such as “Read the public page without submitting a form.”

### Extract paragraphs and merge files locally

Create an output folder in the workspace and use the main Agent chat. For example, ask the Agent to read the public links in a directory, reuse one tab, wait for paragraph text to stabilize for one second, and save one numbered JSON file per page. Ask it to recheck the last page and merge the records into a UTF-8 text file only after verifying the expected page count and length range.

| Task | Tool and options |
| --- | --- |
| Open or reuse a tab | Use `BrowserRead` for an existing tab or `BrowserAct` with a URL. Both accept `summaryOnly: true` to omit page text. Pass a tab and URL together to reuse a tab, or use `navigation: "close"` to close it |
| Select a catalog | A complete group of same-origin links with consistent structure can return a `catalogId`, a count and a `firstUrl` for sampling immediately. For a mixed page, use `BrowserExtract` with a CSS `selector` for the desired links and `catalog: true`. Use `offset` and `limit` to select a range. The default fields capture text and URLs for up to 500 entries |
| Wait for content | Use `countOnly` to count matches, `minCount` for the minimum count and `stableMs` for the stability interval. The default wait is 5000 ms. Set `timeoutMs` up to 60000 and `retries` up to 3 |
| Save a batch | Inspect a sample page and use the paragraph selector with `batch: {catalogId, start, count}` to stage records in memory for one task. Numbering begins at 1. To keep individual records across tasks, add a `prefix` such as `Notes/page-` in an existing folder. This creates `Notes/page-001.json` and subsequent files. A batch accepts up to 10 URLs sharing the tab's protocol, host and port. Redirects stop the batch |
| Save a single page or resume | Supply `saveTo`, `sequence` and an optional `title` for a single page. You can also supply explicit `pages` with these fields and a `url` for each entry. Resubmitting a batch skips matching records after validation. On failure, check the reported sequence, extraction conditions and completed entries |
| Verify and merge | For a fresh comparison of the last page, include `verifyLast: true` on the final batch or resubmit that batch with this option. Supply the same `catalogId` for staged records, or a `prefix` or explicit `files` for saved records. Set `expectedCount` and a new TXT path in `saveTo`. Add sources in `header`. Both extraction and merging support `paragraphsPerPage`, `minChars` and `maxChars` |

Each task can stage up to 500 records and 8 MiB of serialized data. The merged file limit remains 2 MiB. Restarting loses staged records. A failed last-page check discards that staged page so retrying the batch can reuse the others.

Catalog batches already include titles. Select only body paragraphs. `paragraphsPerPage` checks the original match count. When the first match is a heading identical to the catalog title, the merger prints it once and counts only the remaining body paragraphs and characters. An ordinary paragraph with the same text stays in the output.

Review the page labels for access conditions and the intended range before using a catalog. The last-page check reloads the URL and compares the source and all selected paragraphs. The output check reads back the saved TXT file and compares it with the intended text. When the final record was rechecked in this task, `lastPage.outputTailMatched` confirms that the last paragraph in the file matches the reopened page. Other tasks cannot reuse that confirmation. To check other pages, reload and repeat the extraction with `summaryOnly: true` and compare `textHash` for paragraph text or `rowsHash` for all fields.

Direct saves return metadata and checksums. Snapshots, screenshots and full extraction results can still reach the model. Extraction supports up to 5000 visible matches in the main document. Character counts include punctuation and internal spaces and use Unicode code points. Each file must fit within 2 MB. Existing files are never overwritten. Resuming checks local files only. Some pages load more content on scroll, so stable results alone cannot establish completeness.

## Add an MCP server

The Model Context Protocol (MCP) connects the plugin to external tools. A server can be hosted remotely or run as a local process.

1. Open **Settings → Scribe Ai → MCP → Add server**. Choose **Quick create** or **Import configuration**.
2. Set a name and connection type.
   - **Streamable HTTP.** Enter the server's full MCP endpoint. Configure headers or sign-in if required.
   - **Server-sent events (legacy SSE).** Use the endpoint specifically provided for SSE.
   - **Local process (stdio).** Enter a command, arguments, and any required environment variables. The plugin communicates with the process over its standard input and output.
3. To import, paste the MCP JSON or Codex TOML. Review the endpoint or command before proceeding. Recognized credentials go to Obsidian Secret Storage. Imported servers start disabled.
4. Enable the server, complete any requested login, and open its **Tools** tab. Check that the required tools are listed and enabled.
5. Use `/mcp` in Agent chat to choose the service and describe the work. Regular chat only offers eligible read-only tools.

**Treat as read-only** informs the plugin's tool policy. Apply it only to tools whose behavior you have checked. A remote MCP server receives its tool arguments. A local process runs with access available to its OS account.

### Control how tool definitions are loaded

MCP tool definitions use model context. **Auto** considers the character threshold and the remaining space in the default list of up to 10 tools. The Agent can search for additional tools by name. **On demand** loads definitions when needed. **Direct** or an explicitly selected server can expose more than 10 tools, subject to the model's input budget.


When you open an existing conversation, Scribe prepares only the MCP servers that conversation used and that are still enabled with matching connection settings and tools (connections that need fresh authorization or sign-in are not started silently). Opening is never blocked and unused servers are not woken. After a restart, the next request waits a bounded time for used servers to reconnect in parallel: loaded tools and instructions/catalog-only connections are budgeted separately, loaded tools keep the longer budget, catalog-only connections get a shorter budget without borrowing the former's wait, and time already spent connecting since opening is deducted; matching tools are restored in place. If the wait times out, only currently available items are sent, while the chat timeline shows a local waiting, recovered or temporarily unavailable notice and distinguishes disabled, revoked, sign-in required, failed, definition or connection changed, still reconnecting after timeout, and recovered reasons (mixed results keep every reason, counts are deduplicated per service, and service names or connection state are not injected into model prompts). Servers that later connect recover in place without sending stale placeholders or reviving revoked access. Both automatic restore and manual opens from history prepare only servers actually loaded in the current effective scope that remain authorized and have a valid workspace; bounded historical connect durations are kept locally as digests and durations for post-restart wait budgets.

[Models and proxies](../start/models.md) · [Permissions and approvals](../reference/permissions.md) · [Data and outgoing requests](../reference/data.md)
