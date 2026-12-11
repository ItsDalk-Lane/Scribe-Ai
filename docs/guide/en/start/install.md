[User guide](../README.md) / Get started

# Install and update

Scribe Ai requires **Obsidian desktop 1.11.4 or later**. Enable the plugin in the vault where you want to use it. After installation, connect a text model before sending your first message.

## Install from Community plugins

1. Open the target vault in Obsidian desktop.
2. Go to **Settings → Community plugins** and turn on community plugins if restricted mode is active.
3. Select **Browse**, search for **Scribe Ai**, then choose **Install** and **Enable**.
4. Open **Settings → Scribe Ai**. The Scribe Ai icon in the Obsidian ribbon gives you access to Agent chat, comments and remarks, and usage. A preview build may also show Automation.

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
