[User guide](../README.md) / How-to guides

# Workspaces

A workspace specifies the Agent's working directory and groups its chat history.

## Use a local folder as a workspace

1. Open a blank Agent chat. Select the workspace name beside the folder icon at the bottom of the composer. Pick an existing workspace or select **Create workspace**.

   ![① Open the workspace picker in the composer. ② Select Create workspace to add a project folder for the first time.](../../../readme/en/workspace-picker.png)

2. Select **Choose folder** or drop a folder onto the dialog. Check the folder name and select **Create workspace**.

   ![① Check the chosen folder. ② Create workspace selects the new directory for this blank chat.](../../../readme/en/workspace-create.png)

3. Check that the composer shows the new workspace before sending. Describe input and output paths relative to it. The conversation header also shows the active workspace path.

   ![① The composer still shows Product Launch after the message is sent. The General workspace line above the conversation displays its actual folder.](../../../readme/en/workspace-ready.png)

4. Find the conversation later in the workspace's history group. Existing conversations keep their original working directory. If it becomes unavailable, create a new chat in an available workspace and attach the previous conclusions if needed.

The chosen folder is the starting point for tool operations. Check permissions for external files, commands, and protected paths. [Permissions and approvals](../reference/permissions.md)

## Save instructions and preferences

- **Custom instructions.** Edit the vault root's `AGENTS.md` from **Personalization**. Use it for naming conventions, preferred formats, and recurring constraints.
- **Folder instructions.** **Trust folder instructions** starts off. When enabled, relevant vault `AGENTS.md` files can be included in model requests. A local workspace can also load project instructions for paths the Agent works on. Review the instructions and their source.

If a rule is unreadable or too long, the model sees a warning at the end of the current request. Workspace changes are handled the same way. The opening message stays stable. Rule changes and revoked permissions take effect immediately.

## Use the local knowledge base and memory V2

Manage the knowledge base under **Services**. Memory V2 lets you find original chat messages in a workspace. Legacy note settings only prefill the knowledge base scope, exclusions and embedding model.

1. **Prepare a knowledge base embedding model.** Embeddings represent text as vectors of numbers. The knowledge base combines keyword and vector matching.
   - Choose **Download** in **Advanced → Built-in models** to install Chinese BGE and the inference runtime (about 39 MB). After verification the model runs offline. Uninstall removes the downloaded files and stops model inference while keeping the indexes.
   - Alternatively, open a provider in **Models**, fetch its models and add an embedding model. Configure and test it in its own editor. LM Studio can be added as a local provider at `http://127.0.0.1:1234/v1`.
2. **Set the scope.** In **Services → Local knowledge base**, choose the vault or one folder including subfolders. Select Markdown, TXT, PDF, DOCX or XLSX and exclude sensitive files and folders. Choose extraction and embedding models and an optional deep model. For PDFs without extractable text, see “Transcribe a scanned PDF” below.
3. **Check recipients and costs.** A local pre-scan runs on first activation, a recipient change or a wider scope. Review document and chunk counts, addresses and warnings before authorizing. Changed settings require fresh confirmation. If the entire scope is unreadable, fix the folder and scan again.
   - Extraction receives original passages. Embedding can also receive knowledge points, titles, entities, relations and search queries. Deep retrieval can send the question and candidate summaries. Even with local indexing, a cloud chat model can receive matched passages as tool results.
   - The pre-scan estimates extraction and embedding separately. Missing prices leave the total partially unknown. Embedding estimates cover unique original passages within each file. Actual processing also includes derived text. Initial builds, updates, fast and deep searches share monthly token and per-minute request limits. Interactive searches take priority. Existing local indexes can still help when the budget runs out.
   - Settings show category totals, estimated calls and outstanding reservations. Extraction and deep retrieval also appear in **Usage → Knowledge base**. Embeddings are metered separately by the knowledge base and embedding budget.
4. **Search and check sources.** In regular or main Agent chat, use `/knowledge question`, `/kb question`, `/知识库 question` or `/knowledge deep question`. A manual command runs one search before the first model request. **Allow the model to search autonomously** also lets the model initiate searches during a task.
   - Expand the tool card and choose **Open original**. Markdown and TXT open at the line, PDF at the page. Excel shows the sheet and rows and DOCX the heading or paragraph. Office files without an Obsidian preview can still be opened.
   - Check the card when nothing matches, the index is unavailable or permission is missing. A changed, removed or excluded source or changed permission invalidates older results. Resolve the issue and ask again.
5. **Maintain the index.** File changes trigger incremental updates that reuse unchanged passages and vectors. A temporarily unreadable folder keeps its index but drops out of search. Scan again when access returns. Confirmed deletions and explicit exclusions remove affected entries.
   - Choose **Pause**, **Resume** or **Retry failed** in settings. Changing the extraction model rebuilds knowledge structures. Changing the embedding model regenerates vectors. A rebuild can incur new charges.
   - **Clear and disable** keeps original files, exclusions, settings and downloaded models. The database lives at `.scribe-ai/knowledge/knowledge.sqlite`. Check sync settings because vectors may contain sensitive information.
6. **Verify a chat message.** First enable vault memory V2 in the [memory center](memory-v2.md). Then enable **Chat originals** search and allow excerpts for the chat model. The deep model requires separate excerpt access. Searching messages needs no embedding model.

### Adjust extraction requests

**Context-aware batching** is on by default. Scribe groups up to 32 passages from the same file per request according to model input and output capacity. Compare estimated request counts in the pre-scan. Turning batching off processes passages individually without rebuilding the index. If only some results are invalid, Scribe keeps the valid ones and processes affected passages individually. Fallback calls and retries can incur charges.

### Transcribe a scanned PDF

1. A PDF without a text layer appears as a parsing failure. Open its details under **Manage knowledge base** and choose **Transcribe to note**. Without a vision model, you can also use another text recognition tool to create Markdown.
2. Choose an image-capable model. The local pre-scan checks page count and rendering support. Check the recipient address, estimated cost and output path. The default limits are 200 pages and 4 MiB per rendered page.
3. **Start transcription confirms sending page images for this document.** Scribe renders locally, then sends unfinished pages one at a time. It requests a verbatim transcript with no tools available. Calls and retries can incur charges. Check **Usage → Document analysis**.
4. Resume an interrupted run with the same PDF content. Scribe checks the original after valid responses and before writing. It stops if a change is detected. Pages already sent cannot be recalled.
5. Open `scan（转写）.md` beside `scan.pdf`. A number is added for a name collision. Compare each page with the original. The initial marker is `verified: false`. Indexing requires a running knowledge base, Markdown enabled and an allowed note path. Hits point to the transcription note. If the PDF changes later, review and transcribe it again yourself.

[Skills and subagents](skills.md) · [Data and outgoing requests](../reference/data.md) · [Chats and history](chats.md)
