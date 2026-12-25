[User guide](../README.md) / Get started

# Install and update

Scribe Ai requires **Obsidian desktop 1.11.4 or later**. Enable the plugin in the vault where you want to use it. After installation, connect a text model before sending your first message.

## Release and development builds

Check **Settings → Scribe Ai → Advanced**. If it says 1.2.5, also check where the files came from. For manual installs, identify the release tag or source commit used to build them.

| Check | [1.2.5 release](https://github.com/ItsDalk-Lane/Scribe-Ai/releases/tag/1.2.5) | Development branch covered here |
| --- | --- | --- |
| Research and writing | Legacy retrieval and memory | Local knowledge base, scanned PDF transcription, long-term memory V2, and Novel studio |
| Main Agent chat | 16 slash commands and a visible Web viewer | 17 commands including `/knowledge`. The browser runs in the background by default |
| Standalone request logs | Calls such as quick actions can store prompts, inputs, and reply excerpts | New calls keep only usage and metadata by default. Upgrading preserves existing content |

Granting permissions or reinstalling the same release will not add development features. Review [backup and cleanup](../reference/data.md) before upgrading.

## Install from Community plugins

1. Open the target vault in Obsidian desktop.
2. Go to **Settings → Community plugins** and turn on community plugins if restricted mode is active.
3. Select **Browse**, search for **Scribe Ai**, then choose **Install** and **Enable**.
4. Open **Settings → Scribe Ai**. The Scribe Ai icon in the Obsidian ribbon gives you access to Agent chat, comments and remarks, usage, and Automation.

[Obsidian installation instructions](https://obsidian.md/help/community-plugins) · [Scribe Ai Community plugins entry](https://community.obsidian.md/plugins/scribe-ai)

## Install a particular GitHub release

1. Open GitHub Releases and download `manifest.json`, `main.js`, and `styles.css` from the same release's **Assets**.
2. Put the three files in `.obsidian/plugins/scribe-ai/` inside your vault. If you use a custom Obsidian configuration folder, substitute its name for `.obsidian`.
3. Go back to **Settings → Community plugins**, refresh the list of installed plugins, and enable Scribe Ai. You can also restart Obsidian.
4. Check **Current plugin version** under **Scribe Ai → Advanced**.

[GitHub Releases](https://github.com/ItsDalk-Lane/Scribe-Ai/releases)

## Update, disable, or move to another device

- **Community plugin installation.** Check for updates in **Community plugins**, then update Scribe Ai.
- **Manual installation.** Disable the plugin, replace all three files with those from the new release, then enable it.
- **Temporarily disable.** Turn off the plugin under **Community plugins**. Local automations that depend on the running plugin stop.
- **Switch vaults or devices.** Notes, plugin data, and credentials have different storage locations. Back up anything you want to retain. [Data and outgoing requests](../reference/data.md)

If Scribe Ai is missing from the list, check your desktop version, confirm the vault you are using, and make sure the three installer files sit in the same plugin directory. [Troubleshooting](../reference/troubleshooting.md)

Next [Connect a model](models.md) · [Quickstart](quickstart.md)
