[User guide](../README.md) / How-to guides

# References and attachments

Context is the material the plugin selects for a model request. It can include chat history, selected text, attached files, and information retrieved by tools. Name your sources and tell the model what evidence to include.

## Attach a file, folder, or passage

1. Choose **Add context** in the composer to select a note or folder. In a vault chat, type `@` to search by name or path. Check the reference labels to distinguish notes with the same title.
2. Select text in the editor and choose **Conversation** to attach a specific passage from a note.
3. Use the file picker to add local files or folders. The available choices depend on the type of chat. Agent tools follow its current execution mode.
4. Remove unneeded references. If **Send annotations with referenced notes** is on, comments and remarks can be included.

You can also quote a saved conversation from the context picker. For several files, drag them into the composer or select them in the Obsidian file explorer and choose **Add to chat**. Check the references that appear before sending.

### Ask for citations you can verify

> Compare the Owner and Due date properties in the attached notes. Include the value, full path, line number, and a quote for each one. If the body disagrees with the property, quote both.

A search can locate properties, named sections, and related text that repeats the same field. When an excerpt is clipped, ask the Agent to read the relevant lines. For a previous answer, say whether you want the earlier version or the current file. Use the source ID shown in the conversation when more than one passage could match.

## Choose an analysis route

| Attachment | Requirements | What can be sent |
| --- | --- | --- |
| PNG, JPEG, GIF, WebP, or another supported image | A model connection with image input, or an eligible file parsing route | The attached image goes to the chosen model or parser |
| PDF | A PDF analysis model or file parser under **Services → Document analysis** | The PDF model receives the file and relevant question. File parsing uploads the source file |
| Word, PowerPoint, and some other images | A file parsing key. Supported Office formats include DOC, DOCX, PPT, and PPTX | DeepSeek file parsing receives the file and its results can enter the chat |
| Local video | A connection that accepts video and FFmpeg on the computer | The checked or converted video and the current question go to the analysis model |
| Public video URL | A public HTTPS URL and a connection that accepts that input | A link-only connection opens the URL. Other connections can download and convert the video |

You can link a separate key for file parsing or reuse a compatible DeepSeek key. Paste supported images from the clipboard or attach them as files. If an upload fails, check the extension, actual file format, and connection limits. The dedicated PDF route accepts nonempty files up to 12 MiB each.

## Follow up in the same chat

1. Attach a small number of sources and ask for a specific field. For example, “Extract each contract's expiry date and quote where it appears. Report missing or conflicting dates.”
2. Ask “Which contract expires first?” in the same chat. Scribe Ai can reuse unambiguous evidence when the file version and analysis connection match.
3. If you edited a source or changed the analysis connection, confirm that the new material was analyzed. Check scans, small text, and unclear passages against the source.

[Models and providers](../start/models.md) · [Annotations](editor.md) · [Data and outgoing requests](../reference/data.md)
