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
	const { nodeIds: mcpFields } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '#mcp-name, #mcp-url' });
	async function checkMcpStyles(label, pseudo, focused = false) {
		for (const nodeId of mcpFields) await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: pseudo });
		const actual = await evaluate(() => {
			const style = id => getComputedStyle(document.getElementById(id));
			const field = id => {
				const css = style(id);
				return [css.height, css.padding, css.borderWidth, css.borderRadius, css.font, css.borderColor, css.backgroundColor, css.boxShadow];
			};
			return {
				name: field('mcp-name'), url: field('mcp-url'),
				rowBorder: style('mcp-tool').borderWidth, listBorder: style('mcp-tool-list').borderWidth,
				serverListBorder: style('mcp-server-list').borderWidth,
			};
		});
		assert.deepEqual(actual.url, actual.name, label + ' / MCP 地址与名称输入');
		if (focused) assert.notEqual(actual.url.at(-1), 'none', label + ' / MCP 输入焦点环');
		assert.equal(actual.rowBorder, '1px', label + ' / MCP 工具行边框');
		assert.equal(actual.listBorder, '0px', label + ' / MCP 工具列表边框');
		assert.equal(actual.serverListBorder, '1px', label + ' / MCP 服务器列表边框');
	}
	for (const theme of ['light', 'dark']) {
		await evaluate(theme => { document.body.className = 'theme-' + theme; }, theme);
		for (const forced of ['none', 'active']) {
			await send('Emulation.setEmulatedMedia', { features: [
				{ name: 'prefers-color-scheme', value: theme }, { name: 'forced-colors', value: forced },
			] });
			const disclosure = await evaluate(() => {
				const details = document.getElementById('disclosure');
				const summary = details.querySelector('summary');
				const indicator = element => getComputedStyle(element, '::before');
				const direction = element => new DOMMatrix(indicator(element).transform).b;
				const collapsed = direction(summary);
				const border = indicator(summary).borderBottomStyle;
				summary.click();
				const expanded = details.open && direction(summary) > 0;
				summary.click();
				const markdown = document.getElementById('disclosure-markdown');
				const custom = document.getElementById('disclosure-custom');
				return { collapsed: collapsed < 0, border, expanded, nativeMarker: getComputedStyle(summary).listStyleType,
					markdown: getComputedStyle(markdown).listStyleType === 'none' && direction(markdown) > 0,
					custom: indicator(custom).content };
			});
			assert.deepEqual(disclosure, { collapsed: true, border: 'solid', expanded: true, nativeMarker: 'none',
				markdown: true, custom: 'none' }, theme + '/' + forced + ' / 折叠图标单独显示并响应展开');
			if (forced === 'none') {
				const panel = await evaluate(() => {
					const modal = document.getElementById('note-panel');
					const body = modal.querySelector('.scribe-execution-view');
					const input = modal.querySelector('.scribe-task-input');
					modal.scrollIntoView({ block: 'center' });
					const ticks = Array.from(body.querySelectorAll('.scribe-turn-tick'), tick => {
						const rect = tick.getBoundingClientRect();
						const list = tick.closest('ol').getBoundingClientRect();
						const text = body.querySelector('.scribe-chat-column').getBoundingClientRect();
						const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
						return rect.width > 0 && rect.left >= list.left && rect.right <= list.right
							&& (list.right <= text.left || list.left >= text.right) && tick.closest('button').contains(hit);
					});
					const background = getComputedStyle(modal).backgroundColor;
					const box = modal.getBoundingClientRect(), composer = input.getBoundingClientRect();
					const inset = Math.min(composer.left - box.left, box.right - composer.right, box.bottom - composer.bottom);
					const shadow = getComputedStyle(input).boxShadow;
					const edge = getComputedStyle(input, '::before');
					const upperShadow = edge.boxShadow !== 'none' && edge.clipPath !== 'none';
					const parent = body.parentElement;
					body.remove();
					const collapsed = [getComputedStyle(modal).backgroundColor, getComputedStyle(modal).padding];
					parent.prepend(body);
					return { ticks, background, inset, shadow, upperShadow, collapsed };
				});
				assert.deepEqual(panel.ticks, [true, true], theme + ' / 两侧短线完整可见且可点击');
				assert.equal(panel.background, theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(34, 34, 34)', theme + ' / 展开面板的连续底色');
				assert.equal(panel.inset, 16, theme + ' / 展开后沿用宿主输入区留白');
				assert.equal(panel.shadow, 'none', theme + ' / 输入框底部圆角的阴影');
				assert.ok(panel.upperShadow, theme + ' / 输入框上沿保留原有阴影');
				assert.deepEqual(panel.collapsed, ['rgba(0, 0, 0, 0)', '0px'], theme + ' / 初始仅显示输入框');
			}
			await checkMcpStyles([theme, forced, 'rest'].join(' / '), []);
			await checkMcpStyles([theme, forced, 'hover'].join(' / '), ['hover']);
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
				await checkMcpStyles(label, pseudo, !highContrast);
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
