// Drive browser pseudo-classes so the plugin, host and theme sheets compete in the actual cascade.
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

export async function measureStyles(send, subject) {
	const evaluate = async (expression) => {
		const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
		if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
		return result.value;
	};
	const end = Date.now() + 10000;
	while (!await evaluate('document.readyState === "complete" && !!window.styleProbe')) {
		if (Date.now() > end) throw Error('Stylesheet fixture did not mount');
		await delay(50);
	}
	await send('DOM.enable', {});
	await send('CSS.enable', {});
	const { root } = await send('DOM.getDocument', {});
	const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-probe-control]' });
	// One real Tab and pointer move also exercise the browser's input-modality decision.
	await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
	for (const type of ['keyDown', 'keyUp']) {
		await send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
	}
	const point = await evaluate(`(() => {
		const control = document.querySelector('[data-probe-keyboard]');
		if (control !== document.activeElement) throw Error('Tab did not focus the expected control');
		const rect = control.getBoundingClientRect();
		return {x:rect.x + rect.width / 2, y:rect.y + rect.height / 2};
	})()`);
	await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
	if (!await evaluate("document.activeElement.matches(':focus-visible:hover')")) throw Error('Keyboard focus and hover did not coexist');
	const physical = await evaluate(`window.styleProbe(['hover','focus','focus-visible'], 'reduce', '[data-probe-keyboard]')`);
	await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 899, y: 699 });
	await evaluate('document.activeElement.blur()');
	const states = [
		[], ['hover'], ['active'], ['hover', 'active'], ['focus'],
		['focus', 'focus-visible'], ['hover', 'focus', 'focus-visible'], ['hover', 'active', 'focus', 'focus-visible'],
	];
	const rows = [], errors = [...physical.errors];
	for (const motion of ['no-preference', 'reduce']) {
		await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
		for (const state of states) {
			await Promise.all(nodeIds.map(nodeId => send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: state })));
			await delay(180);
			const sample = await evaluate('window.styleProbe(' + JSON.stringify(state) + ',' + JSON.stringify(motion) + ')');
			rows.push({ motion, state, controls: sample.rows });
			errors.push(...sample.errors.map(message => [motion, state.join('+') || 'idle', message].join(' / ')));
		}
	}
	await Promise.all(nodeIds.map(nodeId => send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] })));
	const nativeSteps = await evaluate('window.nativeSteps?.length ?? 0');
	for (let index = 0; index < nativeSteps; index++) {
		const commands = await evaluate('window.nativeSteps[' + index + ']()');
		for (const [method, params] of commands ?? []) await send(method, params);
	}
	await writeFile(subject + '.json', JSON.stringify({ physical, rows, nativeSteps, errors }, null, 2));
	console.log(subject, rows.reduce((count, row) => count + row.controls.length, 0), 'samples,', errors.length, 'mismatches');
	if (errors.length) {
		console.error(errors.slice(0, 8).join('\n'));
		process.exitCode = 1;
	}
}
