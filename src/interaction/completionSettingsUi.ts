import { Setting } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { DiscardReason } from '../orchestration/completion/reconcile';
import { completionBaseUrl, normalizeCompletionSettings, type CompletionSettings } from '../orchestration/completion/settings';
import { keyBinding } from '../orchestration/completion/trigger';
import { renderCredentialLink } from './credentialLink';
import { errorText, tr } from './skills/dialog';
import { uiText } from './uiText';

const discardLabels: Record<DiscardReason, string> = {
	unsupported: tr('位置不支持', 'Unsupported position'),
	circuit_open: tr('熔断中', 'Circuit open'),
	aborted: tr('已取消', 'Cancelled'),
	timeout: tr('超时', 'Timed out'),
	http_error: tr('请求失败', 'Request failed'),
	finish_reason: tr('终止原因不可信', 'Untrusted finish reason'),
	empty: tr('结果为空', 'Empty'),
	no_boundary: tr('找不到安全边界', 'No safe boundary'),
	unbalanced_markdown: tr('标记不闭合', 'Unbalanced markers'),
	unclosed_fence: tr('围栏不闭合', 'Unclosed fence'),
	duplicate_suffix: tr('与后文重复', 'Duplicates suffix'),
	block_conflict: tr('块级冲突', 'Block conflict'),
	stale: tr('文档已变化', 'Document changed'),
};

/** 服务设置里的「自动补全」页：只放配置项，管线本身在 orchestration/completion。 */
export function renderCompletionSettings(panel: HTMLElement, plugin: ScribeAiPlugin): () => void {
	const group = panel.createDiv({ cls: 'scribe-settings-group' });
	const current = () => normalizeCompletionSettings(plugin.services.settings.completion);
	const status = group.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	let disposed = false;
	const save = async (update: (value: CompletionSettings) => CompletionSettings) => {
		try {
			await plugin.saveCompletionSettings(update);
			status.empty();
			return true;
		} catch (error) {
			if (!disposed) status.setText(errorText(error));
			return false;
		}
	};

	new Setting(group).setName(tr('启用自动补全', 'Enable auto-completion'))
		.setDesc(tr('按下触发键时，把光标前后的笔记原文发送给 DeepSeek 的中间填充补全接口，结果显示为幽灵文字，再按一次接受、Esc 丢弃。默认关闭。',
			'Pressing the trigger key sends the note text around the cursor to DeepSeek fill-in-the-middle completion. Results appear as ghost text; press it again to accept or Esc to dismiss. Off by default.'))
		.addToggle((toggle) => toggle.setValue(current().enabled).onChange(async (enabled) => {
			if (!await save((value) => ({ ...value, enabled }))) toggle.setValue(current().enabled);
		}));

	const trigger = new Setting(group).setName(tr('触发按键', 'Trigger key'))
		.setDesc(tr('没有建议时按它请求补全，有建议时按它接受。选中输入框后按下要用的组合键，Esc 取消录制。',
			'Press it to request a completion and press it again to accept. Select the field and press the combination you want; Esc cancels recording.'));
	trigger.addText((entry) => {
		entry.setValue(current().triggerKey);
		entry.inputEl.readOnly = true;
		entry.inputEl.setAttribute('aria-label', tr('触发按键', 'Trigger key'));
		let recording = false;
		entry.inputEl.addEventListener('focus', () => {
			recording = true;
			entry.setValue(tr('按下按键…', 'Press a key…'));
		});
		entry.inputEl.addEventListener('blur', () => {
			recording = false;
			entry.setValue(current().triggerKey);
		});
		entry.inputEl.addEventListener('keydown', (event) => {
			if (!recording) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.key === 'Escape') { entry.inputEl.blur(); return; }
			const binding = keyBinding(event);
			// 只按了修饰键时继续等真正的那一下。
			if (!binding) return;
			recording = false;
			void save((value) => ({ ...value, triggerKey: binding })).then((saved) => {
				if (disposed) return;
				entry.setValue(saved ? current().triggerKey : binding);
				entry.inputEl.blur();
			});
		});
	});

	const credential = new Setting(group).setName(tr('补全 API 密钥', 'Completion API key'));
	const describeCredential = () => {
		const reuse = current().credentialId === undefined
			&& Boolean(plugin.services.settings.communication.credentialIds.deepseek);
		credential.setDesc(reuse ? tr('正在使用模型设置中关联的 DeepSeek 密钥。', 'Uses the DeepSeek key linked in model settings.') : '');
	};
	renderCredentialLink(plugin.app, credential.controlEl, credential.nameEl, {
		text: uiText(),
		read: () => current().credentialId ?? plugin.services.settings.communication.credentialIds.deepseek ?? '',
		change: async (id) => {
			await save((value) => ({ ...value, credentialId: id || null }));
			if (!disposed) describeCredential();
		},
	});
	describeCredential();

	const textRow = (name: string, description: string, read: () => string, write: (value: string) => Promise<boolean>,
		validate?: (typed: string) => string | undefined) => {
		new Setting(group).setName(name).setDesc(description).addText((entry) => {
			entry.setValue(read());
			entry.inputEl.addEventListener('change', () => {
				const typed = entry.getValue().trim();
				status.empty();
				const invalid = validate?.(typed);
				if (invalid) { status.setText(invalid); return; }
				if (typed === read()) { entry.setValue(typed); return; }
				void write(typed).then((saved) => { if (!disposed) entry.setValue(saved ? read() : typed); });
			});
		});
	};
	textRow(tr('接口地址', 'Endpoint'), tr('DeepSeek 中间填充补全的 Beta 地址，请求发往该地址下的 /completions。',
		'DeepSeek beta endpoint for fill-in-the-middle; requests go to /completions under it.'),
	() => current().baseUrl, (value) => save((config) => ({ ...config, baseUrl: value })),
	(typed) => completionBaseUrl(typed) === typed.replace(/\/+$/u, '') ? undefined
		: tr('请输入不带账号密码的 HTTPS 地址（本机服务可用 HTTP）。', 'Enter an HTTPS URL without credentials (HTTP is allowed for local services).'));
	textRow(tr('模型', 'Model'), tr('用于补全的模型名称。', 'Model used for completion.'),
		() => current().model, (value) => save((config) => ({ ...config, model: value })),
		(typed) => typed ? undefined : tr('请填写模型名称。', 'Enter a model name.'));

	const numberRow = (name: string, description: string, min: number, max: number, step: number,
		read: () => number, write: (value: number) => void) => {
		new Setting(group).setName(name).setDesc(description).addText((entry) => {
			entry.inputEl.type = 'number';
			entry.inputEl.min = String(min);
			entry.inputEl.max = String(max);
			entry.inputEl.step = String(step);
			entry.setValue(String(read()));
			entry.inputEl.addEventListener('change', () => {
				const value = Number(entry.inputEl.value);
				if (!Number.isFinite(value) || value < min || value > max) entry.setValue(String(read()));
				else write(value);
			});
		});
	};
	numberRow(tr('温度', 'Temperature'), tr('越高越发散，建议在 0.2～0.7 之间实测。', 'Higher is more varied; try 0.2–0.7.'),
		0, 2, 0.1, () => current().temperature, (value) => void save((config) => ({ ...config, temperature: value })));
	numberRow(tr('超时（毫秒）', 'Timeout (ms)'), tr('超过这个时长就静默丢弃本次补全。连续三次限速、服务端故障或超时后熔断 30 秒。',
		'Discard the completion silently after this long. Three consecutive rate limits, server errors or timeouts open a 30-second circuit breaker.'),
	1000, 30_000, 500, () => current().timeoutMs, (value) => void save((config) => ({ ...config, timeoutMs: value })));
	numberRow(tr('显现时长（毫秒）', 'Reveal duration (ms)'), tr('幽灵文字打字机动画的总时长上限，0 表示立即显示。接受的始终是完整补全。',
		'Upper bound for the typewriter animation; 0 shows it at once. Accepting always inserts the full completion.'),
	0, 2000, 50, () => current().revealMs, (value) => void save((config) => ({ ...config, revealMs: value })));

	const advanced = group.createDiv({ cls: 'scribe-search-advanced' });
	new Setting(advanced).setName(tr('回退到分句标点', 'Fall back to clause punctuation'))
		.setDesc(tr('输出被长度截断且找不到句末标点时，允许退到逗号、顿号。默认关闭。',
			'When output is cut by length and no sentence end is found, allow falling back to commas. Off by default.'))
		.addToggle((toggle) => toggle.setValue(current().clauseFallback).onChange(async (clauseFallback) => {
			if (!await save((value) => ({ ...value, clauseFallback }))) toggle.setValue(current().clauseFallback);
		}));
	new Setting(advanced).setName(tr('附带标题上下文', 'Include heading context'))
		.setDesc(tr('在前文最前面拼上笔记标题和起点之前的标题层级（最多 3 级、200 字符）。会发送原文之外的内容，默认关闭。',
			'Prepends the note title and the heading path before the window (up to 3 levels, 200 characters). Sends content beyond the two raw slices; off by default.'))
		.addToggle((toggle) => toggle.setValue(current().includeHeadingContext).onChange(async (includeHeadingContext) => {
			if (!await save((value) => ({ ...value, includeHeadingContext }))) toggle.setValue(current().includeHeadingContext);
		}));

	const metrics = new Setting(advanced).setName(tr('最近补全', 'Recent completions'))
		.setDesc(tr('还没有补全记录。', 'No completions yet.'));
	const paintMetrics = () => {
		const { total, lengthShare, cacheHitRate, medianMs, p95Ms, discards } = plugin.services.completion.metrics();
		if (!total) return;
		const percent = (value: number) => Math.round(value * 100) + '%';
		metrics.setDesc(tr(
			`最近 ${total} 次：长度截断 ${percent(lengthShare)}，缓存命中 ${percent(cacheHitRate)}，中位 ${medianMs} 毫秒，P95 ${p95Ms} 毫秒。`
			+ (discards.length ? '丢弃：' + discards.map(([reason, count]) => `${discardLabels[reason]} ${count}`).join('、') : ''),
			`Last ${total}: length-capped ${percent(lengthShare)}, cache hit ${percent(cacheHitRate)}, median ${medianMs} ms, P95 ${p95Ms} ms.`
			+ (discards.length ? ' Discarded: ' + discards.map(([reason, count]) => `${discardLabels[reason]} ${count}`).join(', ') : ''),
		));
	};
	paintMetrics();
	const unsubscribe = plugin.services.completion.subscribe(() => { if (!disposed) paintMetrics(); });

	return () => {
		disposed = true;
		unsubscribe();
		group.remove();
	};
}
