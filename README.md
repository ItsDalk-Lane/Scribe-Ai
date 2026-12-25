# Scribe Ai

**English** · [简体中文](README.zh-CN.md)

Chat with your notes, organize research, and run AI tasks inside Obsidian with a model you configure.

[Install in Obsidian](https://community.obsidian.md/plugins/scribe-ai) · [User guide](https://itsdalk-lane.github.io/Scribe-Ai/en/) · [Quick start](#quick-start) · [Watch the demos](#review-a-plan-then-run-it)

![Regular chat in Obsidian answers a question about the attached Book Club Notes with three action items](docs/readme/en/regular-chat.png)

Open a note and click the chat bubble in its header. The note is attached automatically, so you can ask a question or turn your notes into action items.

## Quick start

1. Install and enable **Scribe Ai** in **Settings → Community plugins**. Requires Obsidian desktop 1.11.4 or later.
2. Open **Settings → Scribe Ai → Models**. Connect a provider and add a text model.
3. Open a Markdown note, click the chat bubble in its header, and ask: “Turn this note into three action items.”

## Review a plan, then run it

Open **Agent chat** from the Scribe Ai icon in the left ribbon. Add your notes, choose **Plan** from the slash menu, and describe the result you want. Select **Execute plan** when it looks right. In **Ask for approval** mode, review the file operation before allowing it.

![Agent chat turns two notes into a plan, asks for permission to create a file, and opens the finished checklist](docs/readme/en/agent-plan.gif)

[Download the full walkthrough (1:07, Chinese interface, MP4)](docs/readme/zh-CN/agent-plan.mp4?raw=true)

During a run, the model receives changed checklist items after each tool batch. Reopening a task or compacting its context restores the current checklist.

You can ask follow-up questions about an analyzed PDF or document in the same chat, such as which contract expires first. When the file version and analysis connection match, Scribe reuses fields with a unique value and source. Updated files are analyzed again.

Ask for properties or named sections across several notes, with quotes, paths and line numbers. The search also locates mentions of the named properties in the body so the assistant can check for conflicting values. Complete results can be used directly, and gaps or clipped passages can be read by line. After chat compaction, a question about a specific line can use the previously delivered text and a file-version check in the same request. Ambiguous passages can still be retrieved by source ID.

## Annotate a note and discuss it with AI

Select text and choose **Comment** for feedback or **Remark** for background. Both stay attached to the passage without changing the note text. With **Send annotations with referenced notes** enabled, attach the note in chat and ask what needs revising.

![Add a comment and a remark to an event draft, then ask chat to identify the missing registration deadline from the comment](docs/readme/en/annotations.gif)

Your selected model can receive prompts, relevant notes, attachments, and proposed actions for automatic approval. When enabled, web search receives queries, remote MCP servers receive tool inputs, and document, media, or speech services receive the files and instructions for their task. Cloud services may charge usage fees.

## Local knowledge base and memory V2

Configure the local knowledge base in **Settings → Scribe Ai → Services**. Open the memory center from **Personalization** to manage cross-chat searches. Both features default to off. Legacy note settings only prefill the knowledge base scope, exclusions and embedding model.

### Local knowledge base

1. **Prepare models.** Download Chinese BGE under **Advanced → Built-in models**, or open a provider in **Models**, fetch models and add an embedding model. Configure dimensions, batching and other supported options in that model's editor. LM Studio is an optional local provider. Then choose an extraction model, an optional deep model and an embedding model in **Local knowledge base**.
2. **Choose scope and review the local scan.** Pick the whole vault or one directory recursively, document types (Markdown, TXT, PDF, DOCX, XLSX), exclusions and models. Only actually available text models are listed, and image models and reasoning-only models are not shown. The first enable, a receiver change or a scope expansion shows a local pre-scan first. Review counts, receivers, addresses, warnings and costs, then confirm. The pre-scan calls no model, and changing the configuration invalidates an unused confirmation. If the whole scope cannot be scanned, the dialog shows the actual diagnostic and blocks confirmation, so fix the folder and run a new pre-scan. PDF text layers are indexed, and scanned PDFs without extractable text are reported as failures.
3. **Review limits and costs.** Once enabled and authorized, the knowledge base processes documents in the background at the configured concurrency. Indexing, fast searches and deep searches share one request rate and one monthly token limit. Interactive searches get priority in the queue. It extracts knowledge points, entities and relations, and embeds original chunks plus derived texts. Extraction and embedding costs are shown separately. A missing model price is marked partially unknown, not free. The pre-scan embedding estimate covers original chunks only, with duplicate chunks in a file counted once. Vectorization also includes derived knowledge points, titles, entities and relations, so actual embedding texts and tokens are higher.
4. **Use the index in chat.** In regular chat and main Agent chat, use `/knowledge question`, `/kb question`, `/知识库 question` or `/knowledge deep question`. A manual command runs the lookup once before the first model request and returns the tool message before the model answers from verified excerpts. With **Allow the model to search autonomously** on, the model can call the knowledge lookup tool during a task. Results are verified before each request. If a source changes, is excluded, removed or loses authorization, the old receipt expires and the card reports why instead of quoting stale text. If nothing relevant is found, the reply says so instead of silently using other sources.
5. **Maintain and update.** File changes trigger background updates that extract and re-embed only changed chunks and reuse unchanged passages, knowledge points and vectors. Searches combine keyword and semantic matches and fall back to keywords when embeddings are unavailable. Use **Pause**, **Resume**, **Retry failed**, **Rebuild** and **Clear and disable** in settings. Clearing disables the knowledge base and removes the index while keeping original files, exclusions, configuration and downloaded model files. Rebuilding may charge remote models again.
6. **Check usage.** In **Usage**, extraction and deep retrieval calls count under the separate **Knowledge base** source, not conversations or quick actions. Embedding calls are metered separately by the knowledge base's own usage and by the embedding budget, not by this model usage ledger. The knowledge base settings show usage for initial builds, updates, fast and deep searches, plus the total, estimated call count and tokens reserved for pending requests.

### Find original messages with memory V2

1. In the memory center, enable **Settings → Chat originals** and allow the chat model to receive excerpts. Both options default to off and apply to new tasks. Archived chats require a separate opt-in.
2. In the main Agent chat, ask for the original wording from another chat, using a specific term such as a project name. V2 searches user messages and assistant replies in the current workspace on demand, including messages that never became memories. Current-chat search remains available separately.
3. Deep recall searches with your question and terms from related memories, then checks nearby replies and short follow-up corrections. It needs separate permission to send excerpts to the deep model and may incur model charges. Requests with original chat messages wait for verification before returning.
4. Use **Organize & history → Chat originals** to filter by date, speaker or text, and exclude, restore or permanently exclude messages. The original conversations are kept.

### Long-term memory V2

Open the memory center from **Settings → Scribe Ai → Personalization** or the command palette. Fresh installs and first upgrades load V2 with memory off in a new store. Once enabled, pinned rules and locally selected records can accompany eligible tasks. Personal, workspace, conversation and task records have different scopes. Chat originals default to off. The knowledge base works independently.

- **Review deliveries.** Open a reply’s request details to see pinned text, recall and tool results. You can skip memory before sending or queuing a turn. A preview cannot confirm delivery or adoption.
- **Choose permissions.** Automatic extraction, consolidation and deep recall require separate authorization and may incur model charges. Excerpts and skill suggestions have additional controls. Review destination changes. Pausing or resuming a job cannot restore revoked permissions.
- **Import legacy memories.** Preview and select entries under **Organize & history → Import legacy**. Importing preserves the original files and your current V2 budgets and permissions. Turning memory off keeps your records. Forgetting a record can be undone when offered. Purging it requires separate confirmation. Original conversations remain separate.

See the [memory guide](docs/guide/en/workflows/memory-v2.md) and [data locations](docs/guide/en/reference/data.md).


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

Built-in inference processes text on your device. LM Studio receives text at `127.0.0.1`. Testing sends only a fixed sample.

**Knowledge base**

- Turning it on with provider extraction or embedding models authorizes sending selected chunk text, derived knowledge points, titles, entities and relations, and search queries to those models. Provider fees may apply.
- The first enable, a receiver change or scope expansion shows a local pre-scan before anything is sent or indexed. A failed scope scan shows its diagnostic and blocks confirmation.
- While enabled, matched excerpts shown in a conversation are sent to that conversation's chat model as tool messages, even when extraction and embedding run locally.
- Inline completion and quick action requests now keep only usage and call details by default. Existing content is retained. Choose a time limit or clear it under **Advanced → Data directory**.
- Standalone knowledge traces keep call metadata only, with addresses reduced to origin and path, and never store document text, extracted summaries or authorization details.

**Chat originals**

- Keyword matching runs on this device without an embedding model. Only authorized models may receive matched excerpts. Upgrading clears old chat vectors on this device and keeps conversations and exclusions. Previous service permissions do not enable V2 access.

**Storage**

- Long-term memory is stored in `.scribe-ai/memory-v2/memory.sqlite`. Include hidden directories in backups. The old memory folder (default `Scribe 记忆/`) and previous roots remain excluded from the knowledge base and note indexes.
- The knowledge base database, including vectors, content fingerprints, extracted knowledge and usage, is stored in `.scribe-ai/knowledge/knowledge.sqlite`.
- Message locators, identities for exclusions and the built-in model cache stay under `.scribe-ai/retrieval/`. The chat keyword index lives only in memory.
- Vectors can reveal sensitive information. Exclude `.scribe-ai/` from sync to keep it local. Clearing an index preserves the original files, chats and downloaded model files. [Data and outgoing requests](docs/guide/en/reference/data.md)

## Desktop access and sync

Scribe uses the local filesystem for workspace files, history, and path checks. Commands and local MCP servers can start processes with your account's permissions. Review the workspace, execution mode, and server configuration before granting access. Local tools use environment variables to locate programs and configuration. Google Cloud authentication can also inspect network interfaces to detect a Google Compute Engine environment.

The plugin's main file exceeds the 5 MB limit for Obsidian Sync Standard. Install the plugin on each desktop if you use this plan.

## Build from source

Use Node.js 22.19.0 or later. Run `npm ci` and `npm run build` in the project directory. The build leaves `main.js`, `manifest.json`, and `styles.css` there without installing anything in a vault.

Both builds compare the UI baseline to the reviewed SHA-256 digest in the checker. The default build also checks the available Git history. `npm run build:release` and baseline updates require full history. To tighten the limits, run `npm run check:ui -- --update-baseline`, review the JSON changes, then set `reviewedBaseline` in `scripts/ui-style-baseline.mjs` to the printed digest and rerun `npm run check:ui`. Updating the JSON never changes the digest automatically.

For local installation, set `SCRIBE_VAULT_PLUGIN_DIR` to a test plugin directory and run `npm run build:sync`. Without that variable, the sync command writes to the two development vaults under Desktop.

For extension authors (in Chinese) · [Mini app examples](docs/efficiency-runtime.md) · [Built-in tool design](docs/builtin-tool-architecture.md)

[Releases](https://github.com/ItsDalk-Lane/Scribe-Ai/releases) · [AGPL-3.0 license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
