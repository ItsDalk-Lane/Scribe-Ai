[User guide](../README.md) / Get started

# Models and providers

A provider connection specifies an address, protocol, and authentication method. You can add several models to one connection. Regular chat and Agent chat use text models. Tasks such as image generation and speech require connections that support those operations.

## Connect a text model

1. Open **Settings → Scribe Ai → Models → Add a provider**. Choose a provider you have an account with, or choose **Custom endpoint** or **Local model**.
2. Link credentials if the provider requires them. For an API key, choose an existing entry in Obsidian Secret Storage or create one. For supported account sign-ins, complete authentication in the browser, then save the provider in Obsidian.
3. Select **Fetch models** and add a text model. If the provider does not list models, use **Add model** and enter the exact model ID the API expects.
4. Select **Test chat connection** in the model configuration. Then open a chat, choose the model in the composer, and send a short message such as “Reply with OK.”

The test sends a short request. A successful answer confirms basic text chat. Check image input, tool calling, and media endpoints separately if you use them.

## Configure a local or custom endpoint

| Field | What to enter |
| --- | --- |
| Provider name | Use a name that identifies the connection. Give separate lines or accounts distinct names. |
| Base URL | Enter the API root from the service. Many compatible endpoints use a URL ending in `/v1`. Follow your server's instructions. |
| Protocol | Pick the API protocol implemented by the endpoint. |
| Credential | Link the required key or leave it empty when the server does not require authentication. |
| Model ID | Copy the exact ID from the provider or server. |

For local servers such as Ollama, LM Studio, or llama.cpp, start the server first. Confirm that the address points to a machine you trust. If your connection uses a network proxy, set and save the proxy URL under **Advanced → Network**.

## Understand the model fields

- **Context window.** The amount of material a model can process in one request. It affects the history, references, and tool results that can fit. The unit is a token, which is how a model measures the content it processes.
- **Maximum output tokens.** The limit on the generated answer in one request. Split a long result into parts if needed.
- **Input and output modalities.** The accepted types of data, such as text, images, and video. The model and its connection both affect this.
- **Tool calling.** Agent chat relies on this capability to search, read, write, and call services. A model without it can still answer regular chat messages.
- **Thinking level.** The composer shows reasoning settings for supported models. Higher settings can increase time and output usage.

The catalog shows where it got model information and may mark fields as unknown or conflicting. Override only fields you can verify. Use the model configuration's reset option to go back to automatic values.

## Switch or remove a connection

The composer shows the model that will receive your message. Also check any automation, subagent role, or attachment analysis that used a model before disabling it. A saved task may ask you to review its destination before resuming. Confirm the destination and references first. [Data and outgoing requests](../reference/data.md)

Next [Quickstart](quickstart.md) · [Troubleshoot a connection](../reference/troubleshooting.md)
