[User guide](../README.md) / Get started

# Models and providers

A provider connection specifies an address, protocol, and authentication method. You can add several models to one connection. Regular chat and Agent chat use text models. Tasks such as image generation and speech require connections that support those operations.

## Connect a text model

1. Open **Settings → Scribe Ai → Models → Add a provider**. Choose a provider you have an account with, or choose **Custom endpoint** or **Local model**.

   ![① Select Models. ② Click Add a provider to open the list of connections.](../../../readme/en/model-open-settings.png)

2. Link credentials if the provider requires them. For a local server, check the **Base URL** and **API protocol**. For a cloud API key, choose an existing entry in Obsidian Secret Storage or create one. Complete supported account sign-ins in the browser.

   ![① Enter the Base URL and check the API protocol below it. ② Click Fetch models. The address in this example belongs to a local demo server.](../../../readme/en/model-connection-fields.png)

3. Select **Add model**, check a text model, and verify it appears under **Selected models**, then save. If the provider does not list models, enter the exact model ID the API expects.

   ![① Check the model you want. The demo lists scribe-demo. Use a model ID offered by your own connection.](../../../readme/en/model-select-candidate.png)

4. Expand the saved provider and select the pencil next to the model to open its configuration. Select **Test chat connection** and check the status. Then select the model in a chat and send a short message.

   ![① Select Test chat connection. ② Connection succeeded confirms that the chat endpoint answered the test.](../../../readme/en/model-test-success.png)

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
