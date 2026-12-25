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

## Choose the Agent browser mode

Open **Settings → Scribe Ai → General → Agent browser mode**.

- **Headless (background)** is the default. Pages open offscreen without taking focus. When the Web viewer session is available, the window shares its sign-in cookies. If a background window is unavailable or fails to initialize, an enabled Web viewer can open a visible pane instead. At the background window limit, close unused tabs first.
- **Right split pane** requires **Settings → Core plugins → Web viewer**. Choose it to watch the page as the Agent works.

During execution in main Agent chat, provide a URL or identify an available tab. Try “Read this public help page, list its second-level headings and source URL, and do not submit forms.” You can also specify a local HTML preview in the workspace. Check the execution mode before interacting and read the page again after navigation. Screenshots require image input. Material visible after sign-in can reach the model.

### Extract paragraphs and merge files locally

Prepare an output folder in the workspace. In main Agent chat, specify the page, the content to extract and how to verify it. For example, try the following request.

> From the open public directory, list the first 50 free chapters and their links. Verify access first. Use the same tab in batches of 10. Read paragraphs with `main.content .content-text`. Wait for one second of stability, save one JSON file per chapter in the Notes folder, and return counts only. Check all 50 numbers and a length of 2,000 to 6,000 characters per chapter. Reopen the last chapter to verify paragraph checksums before merging into UTF-8 TXT with title, author and source. Stop at a paywall or verification page.

The CSS selector identifies paragraphs in the main content area. Count matches first if the page structure differs. Only visible elements in the main document are selected. Hidden text, form inputs and adjacent elements are excluded. Leading and trailing spaces are trimmed by default. Character counts use Unicode code points and include punctuation and internal spaces.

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

Direct saves return metadata and checksums. Snapshots, screenshots and full extraction results can still reach the model. Extraction supports up to 5000 visible matches in the main document. Each file must fit within 2 MiB. Existing files are never overwritten. Resuming checks local files only. Some pages load more content on scroll, so stable results alone cannot establish completeness.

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

The model reads tool names, descriptions and parameters. These definitions share input space with your conversation.

- **Auto** checks both the character threshold and the remaining slots. The usual budget is 20 definitions across built-in and MCP tools combined. Newly discovered tools can take the list above 20.
- **On demand** loads full definitions after discovery. Loaded tools can usually be called directly by name.
- **Direct** or an explicitly selected server prioritizes its definitions. The overall limit is 128 declarations. Permissions and model input capacity can lower it further.

Reopening a chat prepares only previously used services with matching settings and current authorization. Sign in again manually if needed. After a restart, the next request waits a limited time for reconnection, longer for loaded tools than for catalog-only services. On timeout only available items are sent. Check the chat timeline for waiting, recovery or failure details. Revoking access or changing a definition invalidates the old tool.

[Models and proxies](../start/models.md) · [Permissions and approvals](../reference/permissions.md) · [Data and outgoing requests](../reference/data.md)
