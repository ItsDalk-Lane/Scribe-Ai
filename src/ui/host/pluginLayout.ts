import type { App, Plugin } from 'obsidian';

/** Obsidian 的布局就绪回调没有可注销的句柄，由插件生命周期失效。 */
export function onPluginLayoutReady(plugin: Pick<Plugin, 'register'> & { app: { workspace: Pick<App['workspace'], 'onLayoutReady'> } },
	run: (isActive: () => boolean) => void) {
	let active = true;
	plugin.register(() => { active = false; });
	plugin.app.workspace.onLayoutReady(() => { if (active) run(() => active); });
}
