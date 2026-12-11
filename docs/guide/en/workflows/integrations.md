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

MCP tool definitions use model context. Choose **Auto**, **On demand**, or **Direct**. Auto uses the character threshold, On demand loads details when the Agent needs them, and Direct includes them at the start.

[Models and proxies](../start/models.md) · [Permissions and approvals](../reference/permissions.md) · [Data and outgoing requests](../reference/data.md)
