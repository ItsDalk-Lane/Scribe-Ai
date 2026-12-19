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
				const controls = await evaluate(() => {
					const root = document.getElementById('review-controls');
					const style = selector => getComputedStyle(root.querySelector(selector));
					const search = root.querySelector('.scribe-automation-search');
					const clear = search.querySelector('button');
					const field = search.querySelector('input');
					const filled = parseFloat(style('input[type="search"]').paddingInlineEnd);
					field.value = '';
					clear.remove();
					const empty = parseFloat(style('input[type="search"]').paddingInlineEnd);
					field.value = field.defaultValue;
					field.after(clear);
					// Read layout before the browser dispatches the deferred toggle event.
					const quote = root.querySelector('.scribe-chat-quote-chip');
					const details = quote.querySelector('details');
					const initial = quote.offsetWidth;
					details.open = true;
					const expanded = quote.offsetWidth;
					details.open = false;
					const form = root.querySelector('form');
					return {
						gaps: ['.scribe-dialog-title', '.scribe-ui-calendar-grid'].map(name => style(name).gap),
						fits: form.querySelector('input').offsetWidth <= form.clientWidth,
						guest: [style('.scribe-view-frame > webview').minHeight, style('.scribe-view-expand-stage > webview').flexGrow],
						clearSpace: filled > empty,
						quote: expanded > initial && expanded >= 290 && quote.offsetWidth === initial,
						stable: Array.from(root.querySelectorAll('.scribe-ui-popover'), panel => getComputedStyle(panel).scrollbarGutter),
					};
				});
				assert.deepEqual(controls, {
					gaps: ['0px 8px', '0px 2px'], fits: true, guest: ['96px', '1'], clearSpace: true, quote: true,
					stable: ['stable', 'stable', 'stable'],
				}, theme + ' / 对话框间距、路径输入、嵌入视图、搜索清除键及可展开的面板');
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
					const backdrop = modal.parentElement.querySelector('.modal-bg');
					const expandedBackdrop = getComputedStyle(backdrop).backgroundColor;
					const box = modal.getBoundingClientRect(), composer = input.getBoundingClientRect();
					const inset = Math.min(composer.left - box.left, box.right - composer.right, box.bottom - composer.bottom);
					const shadow = getComputedStyle(input).boxShadow;
					const edge = getComputedStyle(input, '::before');
					const upperShadow = edge.boxShadow !== 'none' && edge.clipPath !== 'none';
					const parent = body.parentElement;
					const wrapper = document.createElement('div');
					parent.replaceWith(wrapper);
					wrapper.append(parent);
					const wrapped = [getComputedStyle(modal).backgroundColor, getComputedStyle(backdrop).backgroundColor];
					body.remove();
					modal.parentElement.classList.remove('has-transcript');
					const collapsed = [getComputedStyle(modal).backgroundColor, getComputedStyle(modal).padding];
					const collapsedBackdrop = getComputedStyle(backdrop).backgroundColor;
					parent.prepend(body);
					modal.parentElement.classList.add('has-transcript');
					wrapper.replaceWith(parent);
					return { ticks, background, inset, shadow, upperShadow, collapsed, expandedBackdrop, collapsedBackdrop, wrapped };
				});
				assert.deepEqual(panel.ticks, [true, true], theme + ' / 两侧短线完整可见且可点击');
				assert.equal(panel.background, theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(34, 34, 34)', theme + ' / 展开面板的连续底色');
				assert.equal(panel.inset, 16, theme + ' / 展开后沿用宿主输入区留白');
				assert.equal(panel.shadow, 'none', theme + ' / 输入框底部圆角的阴影');
				assert.ok(panel.upperShadow, theme + ' / 输入框上沿保留原有阴影');
				assert.deepEqual(panel.collapsed, ['rgba(0, 0, 0, 0)', '0px'], theme + ' / 初始仅显示输入框');
				assert.equal(panel.expandedBackdrop, 'rgb(68, 68, 68)', theme + ' / 展开时保留宿主遮罩');
				assert.deepEqual(panel.wrapped, [panel.background, panel.expandedBackdrop], theme + ' / 宿主增加一层容器后仍保留展开底色与遮罩');
				assert.equal(panel.collapsedBackdrop, 'rgba(0, 0, 0, 0)', theme + ' / 收起时遮罩透明');
				const viewports = await evaluate(() => {
					const element = id => document.getElementById(id);
					const height = id => element(id).getBoundingClientRect().height;
					const reference = css => {
						const probe = document.createElement('div');
						probe.style.cssText = 'position:absolute;visibility:hidden;height:' + css;
						document.body.append(probe);
						const pixels = probe.getBoundingClientRect().height;
						probe.remove();
						return pixels;
					};
					return {
						job: [height('job-menu'), height('job-menu-open')], jobReference: reference('min(480px, 65dvh)'),
						context: [height('context-window'), height('context-window-open'), height('context-window-folded')],
						contextReference: reference('min(26rem, 60dvh)'),
						gutters: ['context-window', 'context-window-open', 'context-window-folded'].map(id => getComputedStyle(element(id)).scrollbarGutter),
					};
				});
				assert.ok(viewports.job[0] < viewports.job[1] - 100 && Math.abs(viewports.job[1] - viewports.jobReference) < 1,
					theme + ' / 后台任务面板仅在有展开的输出时固定视口');
				assert.ok(viewports.context[0] < viewports.context[1] - 100 && viewports.context[2] < viewports.context[1] - 100
					&& Math.abs(viewports.context[1] - viewports.contextReference) < 1,
					theme + ' / 上下文窗口仅在有展开的来源明细时固定视口');
				assert.deepEqual(viewports.gutters, ['auto', 'stable', 'auto'], theme + ' / 固定视口的上下文窗口才预留滚动条槽位');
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
