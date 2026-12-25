[User guide](../README.md) / How-to guides

# Legacy long-term memory (archive)

Use this page to identify older data. The development branch no longer writes legacy memories or runs legacy reviews. An explicit legacy selection or rollback leaves memory inactive.

## Identify older data

- Older versions stored personal preferences, project decisions, and experience as Markdown in the vault, by default in `Scribe 记忆/`. Older topic files are also eligible for import preview.
- `.scribe-ai/long-term-memory/` contains legacy indexes, versions, undo records, vectors, and background state. These may retain sensitive text and are excluded from the imported content.
- The default and previously configured memory folders remain excluded from the knowledge base and ordinary note indexes. Their absence in search is expected.

## Migrate to V2

Back up the originals and hidden application data. If V2 is inactive, select it in Personalization and reload the plugin. [Enable long-term memory V2](memory-v2.md), then preview and confirm selected entries under **Organize & history → Import legacy**. Check workspace mappings and pending items. Original files stay in place. Old permissions, limits, and jobs do not transfer.

If you already have V2 data on a new device, preview rebinding first. See [data and migration](../reference/data.md).
