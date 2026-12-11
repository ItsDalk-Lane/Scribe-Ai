[User guide](../README.md) / How-to guides

# References and attachments

Context is the material the plugin selects for a model request. It can include chat history, selected text, attached files, and information retrieved by tools. Name your sources and tell the model what evidence to include.

## Attach a file, folder, or passage

1. Choose **Add context** in the composer to select a note or folder. In a vault chat, type `@` to search by name or path. Check the reference labels to distinguish notes with the same title.

   ![① Click the plus button in the composer. ② Choose Note or folder to open the vault picker.](../../../readme/en/refs-add-menu.png)

   ![① Search for and select Review Notes.md. Check the vault path here. Selecting the note adds its reference label to the composer.](../../../readme/en/refs-vault-picker.png)

2. Select text in the editor and choose **Conversation** to attach a specific passage from a note.

   ![① Select the passage in the editor. ② Click the Conversation bubble in the selection toolbar.](../../../readme/en/refs-excerpt-entry.png)

   ![① The composer shows a label for the selected passage. ② It also includes the source note, Launch Brief, so you can check both before sending.](../../../readme/en/refs-excerpt-attached.png)

3. Use the file picker to add local files or folders. The available choices depend on the type of chat. Agent tools follow its current execution mode.
4. Remove unneeded references. If **Send annotations with referenced notes** is on, comments and remarks can be included.

You can also quote a saved conversation from the context picker. For several files, drag them into the composer or select them in the Obsidian file explorer and choose **Add to chat**. Check the references that appear before sending.

### Ask for citations you can verify

> Compare the Owner and Due date properties in the attached notes. Include the value, full path, line number, and a quote for each one. If the body disagrees with the property, quote both.

![① The sent message lists the references. ② The reply identifies the owner, names the section, and quotes the source. Check the wording under Next steps in Launch Brief.](../../../readme/en/refs-note-citation.png)

A search can locate properties, named sections, and related text that repeats the same field. When an excerpt is clipped, ask the Agent to read the relevant lines. For a previous answer, say whether you want the earlier version or the current file. Use the source ID shown in the conversation when more than one passage could match.

## Choose an analysis route

| Attachment | Requirements | What can be sent |
| --- | --- | --- |
| PNG, JPEG, GIF, WebP, or another supported image | A model connection with image input, or an eligible file parsing route | The attached image goes to the chosen model or parser |
| PDF | A PDF analysis model or file parser under **Services → Document analysis** | The PDF model receives the file and relevant question. File parsing uploads the source file |
| Word, PowerPoint, and some other images | A file parsing key under **Services → Document analysis**. Supported Office formats include DOC, DOCX, PPT, and PPTX | DeepSeek file parsing receives the file and its results can enter the chat |
| Local video | A connection that accepts video and FFmpeg on the computer | The checked or converted video and the current question go to the analysis model |
| Public video URL | A public HTTPS URL and a connection that accepts that input | A link-only connection opens the URL. Other connections can download and convert the video |

You can link a separate key for file parsing or reuse a compatible DeepSeek key. Paste supported images from the clipboard or attach them as files. If an upload fails, check the extension, actual file format, and connection limits. The dedicated PDF route accepts nonempty files up to 12 MiB each.

## Follow up in the same chat

This example uses an RSVP card saved in the vault. Choose a model that supports image input, then find the card by name in **Add context**.

![① Search for RSVP-card in Add context. ② Select RSVP-card.png to attach it to the message.](../../../readme/en/refs-image-picker.png)

1. Attach a small number of sources and ask for a specific field. For example, “Extract each contract's expiry date and quote where it appears. Report missing or conflicting dates.”

   ![① The sent message lists the image attachment. ② The reply gives Thursday at 17:00 as the deadline and quotes the wording on the card.](../../../readme/en/refs-image-answer.png)

2. Ask “Which contract expires first?” in the same chat. Scribe Ai can reuse unambiguous evidence when the file version and analysis connection match.

   ![① Ask a follow-up about the time zone. The reply indicates that the card gives a day and time and leaves the time zone unspecified.](../../../readme/en/refs-image-followup.png)

3. If you edited a source or changed the analysis connection, confirm that the new material was analyzed. Check scans, small text, and unclear passages against the source.

[Models and providers](../start/models.md) · [Annotations](editor.md) · [Data and outgoing requests](../reference/data.md)
