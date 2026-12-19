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


## Desktop access and sync

Scribe uses the local filesystem for workspace files, history, and path checks. Commands and local MCP servers can start processes with your account's permissions. Review the workspace, execution mode, and server configuration before granting access. Local tools use environment variables to locate programs and configuration. Google Cloud authentication can also inspect network interfaces to detect a Google Compute Engine environment.

The plugin's main file exceeds the 5 MB limit for Obsidian Sync Standard. Install the plugin on each desktop if you use this plan.

## Build from source

Use Node.js 22.19.0 or later. Run `npm ci` and `npm run build` in the project directory. The build leaves `main.js`, `manifest.json`, and `styles.css` there without installing anything in a vault.

Both builds compare the UI baseline to the reviewed SHA-256 digest in the checker. The default build also checks the available Git history. `npm run build:release` and baseline updates require full history. To tighten the limits, run `npm run check:ui -- --update-baseline`, review the JSON changes, then set `reviewedBaseline` in `scripts/ui-style-baseline.mjs` to the printed digest and rerun `npm run check:ui`. Updating the JSON never changes the digest automatically.

For local installation, set `SCRIBE_VAULT_PLUGIN_DIR` to a test plugin directory and run `npm run build:sync`. Without that variable, the sync command writes to the two development vaults under Desktop.

[Releases](https://github.com/ItsDalk-Lane/Scribe-Ai/releases) · [AGPL-3.0 license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
