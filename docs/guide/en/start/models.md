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

## Add and test an embedding model

Open the provider in **Models**, fetch models, select an **Embedding** entry and save. Open the model to edit its supported fields. Dimensions control the width of each vector. Changing dimensions requires new vectors for the services using that model. Batch size and timeout changes preserve the vector space.

- Qwen China, QwenCloud, Alibaba Cloud Model Studio and their respective subscriptions use separate endpoints and credentials. Fetching models does not switch a subscription to pay-as-you-go.
- Set the resource URL and deployment name for Azure. Use the account ID for Cloudflare Workers AI and specify the gateway ID when using AI Gateway. Check the Bedrock region and identity, and the Vertex AI project, location and credentials. Baseten BEI uses the compatible address provided by a dedicated deployment.
- Check account access for documented candidates. Test the embedding connection with fixed Chinese samples to check vector shape, order, dimensions and semantic relevance. Tests can incur charges. The app checks the provider, plan, endpoint and model. Restricted and unverified plans are disabled in the source picker. Legacy overrides no longer grant permission. Check the document scope and recipient in the knowledge base pre-scan. Memory searches original chat messages without a cloud embedding model.

### Embedding budgets and recovery

Set **Models → Embedding budget** to control monthly input tokens and requests per minute. The defaults are 1,000,000 tokens and 60 embedding requests per minute per cloud credential. Models, the knowledge base, queries and embedding tests share a credential’s limits within this vault on this device. The built-in model and loopback endpoints are exempt. Other devices, credentials and apps do not count against this local budget. Verify the upstream plan when using a custom proxy.

The app reserves the UTF-8 byte count plus four per text and reconciles it with reported usage. Without a receipt the estimate remains. The local calendar month may differ from your billing cycle.

For [OpenCode Go](https://opencode.ai/docs/console/go/), the plugin lists `qwen3-embedding-8b`, `text-embedding-3-small` and `gemini-embedding-2`. It checks five-hour, weekly and monthly usage before sending and pauses when any limit is exhausted. Turn off **Use balance** in OpenCode to avoid using your balance. Other clients can still consume quota between checks.

The local knowledge base displays pauses and retry times. After a rate limit or a known reset time the app resumes automatically. For exhausted credit with no reset time, top up and choose **Retry failed**. Keyword search remains available while paused. On restart, indexing reuses completed cloud batches and processes missing or modified passages.

Choose extraction, deep and embedding models in **Services → Local knowledge base**. Looking up chat originals in memory requires no embedding model. To use the built-in model, download it in **Advanced → Built-in models**. [Use the knowledge base and memory](../workflows/projects.md)

## Understand the model fields

- **Context window.** The amount of material a model can process in one request. It affects the history, references, and tool results that can fit. The unit is a token, which is how a model measures the content it processes.
- **Maximum output tokens.** The limit on the generated answer in one request. Split a long result into parts if needed.
- **Input and output modalities.** The accepted types of data, such as text, images, and video. The model and its connection both affect this.
- **Tool calling.** Agent chat relies on this capability to search, read, write, and call services. A model without it can still answer regular chat messages.
- **Thinking level.** The composer shows reasoning settings for supported models. Higher settings can increase time and output usage.

The catalog shows where it got model information and may mark fields as unknown or conflicting. Override only fields you can verify. Use the model configuration's reset option to go back to automatic values.

When you refresh models, matching Pi and Models.dev entries can supply missing reasoning levels. If an official OpenRouter account lists a text model without effort information, the plugin can fetch the public OpenRouter catalog once during that refresh. This extra request includes no API key, model list, notes or memory. The plugin only fills gaps for models in your account list. If the public lookup fails, the account list is still available.

**Official documentation.** When you click **Fetch models**, the plugin can check public documentation anonymously if an official connection lists text models with missing reasoning levels or defaults. Google, Cerebras and Groq each use one page. For OpenAI the plugin reads the official index and matching model pages. Those URLs contain public model names.

For other built-in official connections, a current Models.dev catalog can point to a documentation site. The plugin checks the site against the built-in API address and the selected protocol. It then reads the site's `/llms.txt` index and selects up to three Markdown guides on reasoning from the same site. It skips the lookup if more than three pages qualify. It does not follow redirects. For xAI it uses the verified new site at `docs.grok.com`. The shared parser requires the protocol's reasoning parameter and a table that identifies the exact model, supported levels and a single default. Recommendations alone or conflicting pages leave existing behavior unchanged.

Documentation requests include no API key, private aliases, notes or memory. Proxies and custom services need their own evidence. The lookup waits up to five seconds. If a page fails to load, Scribe keeps the provider list and skips that page for 15 minutes in the current session. Verified levels are cached locally for seven days. Indexes and valid pages without conclusive effort information are cached for one day. Clicking again still refreshes the provider list. The plugin checks cached pages again as needed after they expire. Saving the connection keeps selected model details in settings. Regular chat and memory maintenance do not trigger documentation lookups.

## Switch or remove a connection

The composer shows the model that will receive your message. Also check any automation, subagent role, or attachment analysis that used a model before disabling it. A saved task may ask you to review its destination before resuming. Confirm the destination and references first. [Data and outgoing requests](../reference/data.md)

Next [Quickstart](quickstart.md) · [Troubleshoot a connection](../reference/troubleshooting.md)
