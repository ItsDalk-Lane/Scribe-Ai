/**
 * Rebuild the plugin in the project directory after a run completes without cancellation.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	pi.on('agent_settled', async (event, ctx) => {
		if (event.aborted) return;
		ctx.ui.setStatus('scribe-rebuild', 'rebuilding plugin');
		const { code, stderr } = await pi.exec('npm', ['run', 'build'], { cwd: ctx.cwd });
		ctx.ui.setStatus('scribe-rebuild', undefined);
		if (code !== 0) {
			ctx.ui.notify(`Rebuild failed: ${stderr.trim().split('\n').slice(-3).join(' | ')}`, 'error');
		}
	});
}
