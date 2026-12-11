[User guide](../README.md) / How-to guides

# Generate images, video, and speech

Agent chat can use configured services to generate images, video, or speech, or transcribe audio. Image and video editing require compatible connections. A chat model with visual input can answer questions about media, while a media model performs generation or editing.

## Configure a media connection

1. Under **Settings → Scribe Ai → Models**, add a provider model with the media type you need. Check the exact model ID when adding it manually.
2. Open **Services → Media**. Choose a model for image generation, image editing, video generation, video editing, speech synthesis, or speech recognition as required.
3. Under **General → Media output folders**, set a vault-relative path such as `Attachments/Generated Images`. A blank output setting can save results in the chat cache.
4. Begin with a small request from an Agent chat whose text model can call tools.

## Provide inputs and check the result

| Task | What to request |
| --- | --- |
| Generate an image | “Make a landscape cover for this book club note without text. Show it in the chat.” |
| Edit an image | Attach the source and describe what should change or stay in the image |
| Generate or edit video | Specify duration, aspect ratio, movement, and source files. Identify first and last frames or reference videos explicitly. Supported parameters depend on the connection |
| Synthesize speech | Provide the text, supported voice, language, and speed |
| Transcribe audio | Provide an authorized audio file and request a transcript in the source language. Timestamp support and formats depend on the connection |

Review the model, operation, inputs, and destination on the approval card. When you need to keep or link the output in a note, check where it was saved and move or copy it to your intended vault folder as needed.

## Follow a longer video job

A video request can return a remote job before the output is ready. The chat card shows submission, queueing, generation, download, and completion. Select **Resume checking** if it is available after a pause or connection failure. If submission is uncertain, check the original job and the provider record before generating a duplicate.

[Analyze an existing file](attachments.md) · [Data and outgoing requests](../reference/data.md) · [Usage](../reference/usage.md)
