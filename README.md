# Scribe Ai

**English** · [简体中文](README.zh-CN.md)

Chat with your notes, organize research, and run AI tasks inside Obsidian with a model you configure.

[Install in Obsidian](https://community.obsidian.md/plugins/scribe-ai) · [Development guide](https://itsdalk-lane.github.io/Scribe-Ai/en/) · [Quick start](#quick-start) · [Walkthrough](#walkthrough) · [Watch the demos](#review-a-plan-then-run-it)

> **Build scope**　This page tracks the development branch. Its manifest and the [published release](https://github.com/ItsDalk-Lane/Scribe-Ai/releases/tag/1.2.5) both say 1.2.5. The knowledge base, scanned PDF transcription, memory, Novel studio and background browser described below are available in the development build. Check the [version comparison](docs/guide/en/start/install.md) before installing.

![Regular chat in Obsidian answers a question about the attached Book Club Notes with three action items](docs/readme/en/regular-chat.png)

Open a note and click the chat bubble in its header. The note is attached automatically, so you can ask a question or turn your notes into action items.

## Quick start

1. Install and enable **Scribe Ai** in **Settings → Community plugins**. Requires Obsidian desktop 1.11.4 or later.
2. Open **Settings → Scribe Ai → Models**. Connect a provider and add a text model.
3. Open a Markdown note, click the chat bubble in its header, and ask: “Turn this note into three action items.”

## Walkthrough

[Download the test vault recording (Chinese interface, first 57 seconds)](docs/readme/zh-CN/note-workflows.mp4?raw=true)

| Time | Task | Steps |
| --- | --- | --- |
| 00:00 | Edit a proposed change | Open Agent chat from the ribbon, use **Ask for approval**, request a note edit, edit the proposal in the approval card, check the updated diff and save the confirmed draft. |
| 00:30 | Update a summary on save | Open **Automation** from the ribbon and add a lifecycle hook for file modifications. Choose the summary update action, select a watched folder and enable it. Save a note and check its summary property and the run history. |

## Review a plan, then run it

Open **Agent chat** from the Scribe Ai icon in the left ribbon. Add your notes, choose **Plan** from the slash menu, and describe the result you want. Select **Execute plan** when it looks right. In **Ask for approval** mode, review the file operation before allowing it.

![Agent chat turns two notes into a plan, asks for permission to create a file, and opens the finished checklist](docs/readme/en/agent-plan.gif)

[View the Plan command in the slash menu](docs/readme/en/slash-menu.png)

[Download the full walkthrough (1:07, Chinese interface, MP4)](docs/readme/zh-CN/agent-plan.mp4?raw=true)

During a run, the model receives changed checklist items after each tool batch. Reopening a task or compacting its context restores the current checklist.

You can ask follow-up questions about an analyzed PDF or document in the same chat, such as which contract expires first. When the file version and analysis connection match, Scribe reuses fields with a unique value and source. Updated files are analyzed again.

Ask for properties or named sections across several notes, with quotes, paths and line numbers. The search also locates mentions of the named properties in the body so the assistant can check for conflicting values. Complete results can be used directly, and gaps or clipped passages can be read by line. After chat compaction, a question about a specific line can use the previously delivered text and a file-version check in the same request. Ambiguous passages can still be retrieved by source ID.

## Annotate a note and discuss it with AI

Select text and choose **Comment** for feedback or **Remark** for background. Both stay attached to the passage without changing the note text. With **Send annotations with referenced notes** enabled, attach the note in chat and ask what needs revising.

![Add a comment and a remark to an event draft, then ask chat to identify the missing registration deadline from the comment](docs/readme/en/annotations.gif)

[View the Remark action on a selection](docs/readme/en/annotation-editor.png)

Your selected model can receive prompts, relevant notes, attachments, and proposed actions for automatic approval. When enabled, web search receives queries, remote MCP servers receive tool inputs, and document, media, or speech services receive the files and instructions for their task. Cloud services may charge usage fees.

**Selection quick actions expand note links.** Even one selected wiki link can send the chosen model an entire note and one more level of linked notes. [Check selections and links](docs/guide/en/workflows/editor.md) before running an action.

## Research and writing on the development branch

| Task | Steps and boundaries |
| --- | --- |
| [Search the local knowledge base](docs/guide/en/workflows/projects.md) | Off in a new vault. Choose document scope, extraction and embedding models under **Services → Local knowledge base**. Review the local pre-scan and authorize. Use `/knowledge question` or `/knowledge deep question` in regular or main Agent chat. Check the source in the tool card. |
| [Transcribe scanned PDFs](docs/guide/en/workflows/projects.md) | For files without a text layer, choose **Transcribe to note** in file details. Check cost and recipient before starting. The vision model receives individual page images. Verify the resulting note. |
| [Save memory](docs/guide/en/workflows/memory-v2.md) | Open the memory center from Personalization. Choose **Settings → Memory · entire vault → Enable memory** and confirm. Memory starts off in a new vault and uses two fresh databases. Learning and maintenance share one model. Preference comparisons favor disabling extra reasoning when supported. Short tasks can use lower reasoning effort depending on the evidence. For some official endpoints that list only model names, **Fetch models** can use a public catalog to locate official documentation. It reads tables with exact model IDs, supported levels and defaults, then caches the results locally. |
| [Review topic pages](docs/guide/en/workflows/memory-v2.md) | Use **Topics and archives** to check evidence, continue through long lists and preview structural edits. General is the default layout. Compare selected lines locally. Approve a one-time model review, retention and local embeddings separately. Back up both memory databases together before upgrading. |
| [Find original messages](docs/guide/en/workflows/memory-v2.md) | After enabling memory, turn on **Chat originals** search and allow excerpts for the chat model. Archived messages and deep model excerpts require separate choices. Ask by name in a new task and check the delivery record. |
| [Write a novel](docs/guide/en/workflows/novel.md) | Choose **Open novel studio** in the command palette. Manual writing needs no model. Adopt AI drafts before they enter the manuscript. Check indexing scope first. Back up the book folder and `.scribe-ai/novels/` separately from manuscript exports. |
| [Browse and connect MCP](docs/guide/en/workflows/integrations.md) | The default background browser can share Web viewer sign-ins. To watch actions, choose **Right split pane** under **General → Agent browser mode** and enable Web viewer. |

### Built-in model downloads and WebAssembly

Scribe bundles the JavaScript for Transformers.js.

1. Choose **Download** under **Advanced → Built-in models** to fetch about **38.72 MB** over HTTPS. You can cancel during download and uninstall after installation.
2. Scribe checks each file against a fixed size and SHA-256 digest before use. The download requests contain no notes, chat messages, search queries or model API keys.
3. Verified files are cached in `.scribe-ai/retrieval/models/` inside each vault. The built-in model then works offline. Uninstall removes the downloaded model and runtime while keeping originals and indexes. Use **Download** again to replace missing or damaged files.

| Source | What Scribe downloads and why |
| --- | --- |
| [Hugging Face](https://huggingface.co/Xenova/bge-small-zh-v1.5) (`huggingface.co` and its file hosts, including `*.hf.co`) | The quantized BGE-small-zh-v1.5 model, tokenizer and configuration used to turn text into vectors (24.45 MB). |
| [jsDelivr](https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.0-dev.20260914-8d85527a0/dist/) (`cdn.jsdelivr.net`) | The executable WebAssembly (WASM) module for [Microsoft ONNX Runtime Web](https://github.com/microsoft/onnxruntime). It runs inference on your CPU in a background worker (14.26 MB). |

### What stays local and what can be sent

- Built-in inference runs locally. External knowledge base services can receive passages, derived text and queries. Retrieved excerpts can reach the chat model even when indexing runs entirely on your device.
- The development branch keeps only usage and call metadata by default for new standalone requests such as quick actions and completion. The 1.2.5 release can store prompts, inputs and reply excerpts. Upgrading preserves old content. Clear it under **Advanced → Data directory**. Standalone knowledge base traces keep metadata only.
- Include hidden data in backups. Memory, knowledge base data, chats and model caches live in `.scribe-ai/memory-v2/`, `.scribe-ai/knowledge/`, `.scribe-ai/conversations/` and `.scribe-ai/retrieval/` respectively. Treat vectors and histories as sensitive as the source text. See [data and outgoing requests](docs/guide/en/reference/data.md) and [usage](docs/guide/en/reference/usage.md).

## Desktop access and sync

Scribe uses the local filesystem for workspace files, history, and path checks. Commands and local MCP servers can start processes with your account's permissions. Review the workspace, execution mode, and server configuration before granting access. Local tools use environment variables to locate programs and configuration. Google Cloud authentication can also inspect network interfaces to detect a Google Compute Engine environment.

The plugin's main file exceeds the 5 MB limit for Obsidian Sync Standard. Install the plugin on each desktop if you use this plan.

## Build from source

Use Node.js 22.19.0 or later. Run `npm ci` and `npm run build` in the project directory. The build leaves `main.js`, `manifest.json`, and `styles.css` there without installing anything in a vault.

Both builds compare the UI baseline to the reviewed SHA-256 digest in the checker. The default build also checks the available Git history. `npm run build:release` and baseline updates require full history. To tighten the limits, run `npm run check:ui -- --update-baseline`, review the JSON changes, then set `reviewedBaseline` in `scripts/ui-style-baseline.mjs` to the printed digest and rerun `npm run check:ui`. Updating the JSON never changes the digest automatically.

For local installation, set `SCRIBE_VAULT_PLUGIN_DIR` to a test plugin directory and run `npm run build:sync`. Without that variable, the sync command writes to the two development vaults under Desktop.

For extension authors (in Chinese) · [Mini app examples](docs/efficiency-runtime.md) · [Built-in tool design](docs/builtin-tool-architecture.md)

[Context replay](docs/context-delivery.md) · [Memory acceptance](docs/agent-memory-v2/README.md) · [Indexing and transcription](docs/knowledge-batching-and-scanned-transcription.md) · [Maintain the help center](docs/site/README.md)

[Releases](https://github.com/ItsDalk-Lane/Scribe-Ai/releases) · [AGPL-3.0 license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
