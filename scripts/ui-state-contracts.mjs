import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function checkUiStates(send) {
	async function evaluate(fn, ...args) {
		const { result, exceptionDetails } = await send('Runtime.evaluate', {
			expression: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')', returnByValue: true,
		});
		if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
		return result.value;
	}
	const end = Date.now() + 10000;
	while (!await evaluate(() => document.readyState === 'complete' && Boolean(document.getElementById('ordinary')))) {
		if (Date.now() > end) throw Error('界面状态样例加载失败');
		await delay(50);
	}
	await send('DOM.enable', {});
	await send('CSS.enable', {});
	const { root } = await send('DOM.getDocument', {});
	const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-focus]' });
	assert.equal(nodeIds.length, 4);
	for (const theme of ['light', 'dark']) {
		await evaluate(theme => { document.body.className = 'theme-' + theme; }, theme);
		for (const forced of ['none', 'active']) {
			await send('Emulation.setEmulatedMedia', { features: [
				{ name: 'prefers-color-scheme', value: theme }, { name: 'forced-colors', value: forced },
			] });
			for (const hover of [false, true]) {
				const pseudo = ['focus', 'focus-visible', ...(hover ? ['hover'] : [])];
				for (const nodeId of nodeIds) await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: pseudo });
				const actual = await evaluate(() => {
					const style = id => getComputedStyle(document.getElementById(id));
					const disabled = id => [style(id).opacity, style(id).cursor];
					const search = document.getElementById('web-search');
					const palette = document.createElement('span');
					palette.style.color = 'var(--scribe-host-select-highlight)';
					search.append(palette);
					const highlight = getComputedStyle(palette).color;
					palette.remove();
					return {
						forced: matchMedia('(forced-colors: active)').matches,
						ordinary: style('ordinary').boxShadow, model: style('model').boxShadow,
						queue: [style('queue').outlineWidth, style('queue').outlineOffset, style('queue').boxShadow],
						disabled: disabled('disabled'), queueAction: disabled('queue-action'),
						destination: disabled('destination'), reviewAction: disabled('review-action'),
						search: [style('web-search').outlineWidth, style('web-search').outlineOffset,
							style('web-search').outlineColor, style('web-search').boxShadow], highlight,
					};
				});
				const label = [theme, forced, hover ? 'hover' : 'keyboard'].join(' / ');
				const highContrast = forced === 'active';
				assert.equal(actual.forced, highContrast, label);
				assert.deepEqual(actual.disabled, ['0.5', 'default'], label + ' / 默认禁用');
				assert.deepEqual(actual.queueAction, ['0.55', 'default'], label + ' / 排队操作');
				assert.deepEqual(actual.destination, [highContrast ? '1' : '0.7', 'default'], label + ' / 审阅下拉禁用');
				assert.deepEqual(actual.reviewAction, ['0.7', 'not-allowed'], label + ' / 审阅按钮禁用');
				assert.deepEqual(actual.search.slice(0, 2), ['2px', '1px'], label + ' / 网页搜索描边');
				assert.equal(actual.search[3], 'none', label + ' / 网页搜索阴影');
				if (highContrast) {
					assert.equal(actual.search[2], actual.highlight, label + ' / 网页搜索强制色彩');
				} else {
					assert.match(actual.ordinary, /0px 0px 0px 2px$/u, label + ' / 默认外圈');
					assert.match(actual.model, /0px 0px 0px 2px inset$/u, label + ' / 模型类型内圈');
					assert.deepEqual(actual.queue.slice(0, 2), ['2px', '1px'], label + ' / 排队编辑描边');
					assert.match(actual.queue[2], /0px 0px 0px 2px$/u, label + ' / 排队编辑宿主阴影');
					assert.notEqual(actual.search[2], actual.highlight, label + ' / 网页搜索普通配色');
				}
			}
		}
	}
	console.log('共享控件状态检查通过（浅色、深色、强制色彩及焦点叠加悬停）');
}
