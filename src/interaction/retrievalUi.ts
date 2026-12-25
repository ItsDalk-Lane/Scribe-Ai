import { Notice, setTooltip } from 'obsidian';
import { createHostButton } from '../ui/host/nativeControls';
import type { ModelOverride, QueuedModelDestination, TaskRequest } from '../types';
import type ScribeAiPlugin from '../main';
import { builtinRef } from '../orchestration/semantic/backend';
import { workspaceKey } from '../orchestration/semantic/recall';
import { confirmAction } from './ConfirmModal';
import { captureTaskGrant, recipientFromDestination } from '../orchestration/memoryV2/capture';
import { selectedMemoryPipeline } from '../orchestration/memoryV2/runtime';
import { tr } from './locales/translate';

/** 提交时固定本轮可读取的来源，之后的设置变化不会扩大已提交的这一轮。 */
export function captureReading(plugin: ScribeAiPlugin, request: TaskRequest, destination?: QueuedModelDestination) {
	const index = plugin.services.retrieval;
	if (!index || !destination || request.intent === 'review' || request.goalRound || request.conversationSource || request.selection) return;
	request.reading = index.capture(destination, workspaceKey(request.workspace));
}

/** 在新输入进入提交或队列时冻结长期记忆授权与聊天接收方；旧任务缺少该记录时保守不注入。 */
export async function captureMemoryGrant(plugin: ScribeAiPlugin, request: TaskRequest, destination?: QueuedModelDestination, persistDenial = false) {
	const pipeline = selectedMemoryPipeline(plugin.services.settings);
	const v2Selected = pipeline === 'v2';
	if (pipeline==='disabled') { request.memoryV2Disabled=true; return; }
	const memoryV2 = plugin.services.memoryV2;
	if (memoryV2 && request.memoryV2Grant === undefined && v2Selected) {
		const ownerContext = plugin.services.localState?.memoryScope ?? '';
		// 提取与整理接收方必须与主聊天接收方分别绑定；后台实际发往哪个模型，提交时就授权哪个模型。
		const receivers = memoryV2.backgroundReceivers();
		const captured = await captureTaskGrant(memoryV2, {
			ownerContext, request, capturedBy: persistDenial ? 'queue' : 'submit',
			recipient: recipientFromDestination(plugin.services.settings, destination),
			...(memoryV2.deepReceiver() ? { deepRecipient: memoryV2.deepReceiver()! } : {}),
			...(receivers.extract ? { extractRecipient: receivers.extract } : {}),
			...(receivers.consolidate ? { consolidateRecipient: receivers.consolidate } : {}),
			...(plugin.services.settings.memoryV2?.originalTextAuthorized === true ? { originalTextAuthorized: true } : {}),
			...(plugin.services.settings.memoryV2?.deep?.originalTextAuthorized === true ? { deepOriginalAuthorized: true } : {}),
			...(request.workspace ? { workspace: request.workspace } : {}),
			roundText: request.instruction,
		});
		if (captured) request.memoryV2Grant = captured;
	}
	if (v2Selected && !request.memoryV2Grant) request.memoryV2Disabled=true;
}

export function confirmRetrieval(plugin: ScribeAiPlugin, title: string, message: string, confirmText: string, cancelText = tr('cancel')) {
	return new Promise<boolean>(resolve => {
		let accepted = false;
		confirmAction(plugin.app, { title, message, confirmText, cancelText, onConfirm: () => { accepted = true; }, onClose: () => resolve(accepted) });
	});
}

export function modelReferences(plugin: ScribeAiPlugin, provider: string, model?: string) {
	const index = plugin.services.retrieval;
	const refs = index?.references?.(provider, model) ?? [];
	if (!refs.length) return;
	return { services: tr('service-notes'), n: refs.reduce((n, key) => n + index[key].status.vectors, 0) };
}

export function removalText(plugin: ScribeAiPlugin, message: string, provider: string, model?: string) {
	const refs = modelReferences(plugin, provider, model);
	return refs ? message + '\n\n' + tr('source-referenced', refs) : message;
}

/** Prompt before applying a provider draft, including a model editor nested in that draft. */
export async function confirmModelChanges(plugin: ScribeAiPlugin, provider: string, models: string[],
	overrides: Record<string, ModelOverride>, changedAddress = false) {
	const { settings, retrieval } = plugin.services;
	const affected = retrieval?.references?.(provider);
	if (!affected?.length) return true;
	const messages: string[] = [];
	for (const model of new Set(affected.map(key => retrieval[key].config.model.model))) {
		const before = settings.modelOverrides[provider]?.[model];
		const after = overrides[model];
		const refs = modelReferences(plugin, provider, model)!;
		const space = (o?: ModelOverride) => {
			const opt = o?.embedding;
			return JSON.stringify([o?.baseUrl, o?.protocol, opt?.deployment, opt?.dimensions, opt?.region,
				opt?.projectId, opt?.gatewayId, opt?.accountId]);
		};
		if (!models.includes(model) || (after?.type && after.type !== 'embedding')) {
			messages.push(model + ' · ' + tr('source-referenced', refs));
		} else if ((changedAddress && !after?.baseUrl) || space(before) !== space(after)) {
			messages.push(model + ' · ' + tr('source-model-switch', refs));
		}
	}
	return !messages.length || confirmRetrieval(plugin, tr('source-model'), messages.join('\n\n'), tr('save'));
}

export function renderBuiltinModel(root: HTMLElement, plugin: ScribeAiPlugin) {
	const { embeddings, retrieval } = plugin.services;
	if (!embeddings) return () => {};
	const group = root.createDiv({ cls: 'scribe-settings-group' });
	group.createDiv({ cls: 'scribe-settings-group-title', text: tr('builtin-group') });
	const row = group.createDiv({ cls: 'scribe-source-row' });
	row.createSpan({ text: builtinRef.model });
	const { builtin } = embeddings;
	const button = createHostButton(row, 'scribe-builtin-action', 'primary', 'sm');
	let disposed = false;
	let timer: number | undefined;
	const update = () => {
		if (disposed) return;
		const working = builtin.downloading;
		const installed = !!builtin.installed;
		const label = working ? tr('cancel') + ' · ' + (builtin.progress?.percent ?? 0) + '%'
			: installed ? tr('uninstall') : tr('builtin-download');
		button.setText(label);
		button.disabled = builtin.uninstalling || (!working && builtin.installed === undefined);
		button.setAttribute('data-variant', working ? 'default' : installed ? 'danger' : 'primary');
		setTooltip(button, working ? tr('cancel') : installed ? tr('builtin-remove') : tr('builtin-help'));
	};
	const run = async () => {
		const cancel = builtin.downloading;
		try {
			const task = builtin.installed || cancel ? retrieval.uninstall() : retrieval.install();
			update();
			window.clearInterval(timer);
			timer = window.setInterval(update, 240);
			await task;
		} catch {
			if (!cancel && !builtin.uninstalling && builtin.progress?.phase === 'failed') new Notice(tr('embedding-error'));
			else if (builtin.installed && !cancel) new Notice(tr('source-storage'));
		} finally { window.clearInterval(timer); update(); }
	};
	button.addEventListener('click', () => void run());
	const unsubscribe = retrieval.subscribe(update);
	update();
	void builtin.inspect().then(update);
	if (builtin.downloading) timer = window.setInterval(() => {
		update();
		if (!builtin.downloading) window.clearInterval(timer);
	}, 240);
	return () => { disposed = true; window.clearInterval(timer); unsubscribe(); };
}
