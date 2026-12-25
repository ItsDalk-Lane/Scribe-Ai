import { useEffect, useState, type ReactNode } from 'react';
import { Notice } from 'obsidian';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import { Switch } from '../../ui/Switch';
import { DEFAULT_MEMORY_ROOT } from '../../orchestration/memory/paths';
import {
	normalizeMemoryConsolidationSettings,
	normalizeMemoryRecallSettings,
	normalizeMemoryRetrospectiveSettings,
	normalizeMemorySettings,
	type MemoryConsolidationSettings,
	type MemoryRecallSettings,
	type MemoryRetrospectiveSettings,
} from '../../orchestration/memory/settings';
import type { ModelChoice } from '../../orchestration/memory/types';
import { tr } from '../locales/translate';
import { selectUiText } from '../uiLanguage';
import { normalizeMemoryV2Settings } from '../../orchestration/memoryV2/settings';
import { confirmMemoryAction, openLegacyImportPreview, openMemoryModal } from './MemoryDialogs';
import { memoryErrorText, messageOf, retrospectiveReceiverDisplay, type MemoryHost } from './memoryCommon';

export interface MemorySettingsBridge {
	saveMemorySettings(enabled: boolean): Promise<void>;
	saveMemoryRoot(root: string): Promise<void>;
	saveMemoryRecallSettings(update: Partial<MemoryRecallSettings>): Promise<void>;
	saveMemoryRetrospectiveSettings(update: Partial<MemoryRetrospectiveSettings>): Promise<void>;
	saveMemoryConsolidationSettings(update: Partial<MemoryConsolidationSettings>): Promise<void>;
	saveMemoryV2Runtime?(runtime: 'legacy' | 'v2'): Promise<void>;
	openSettingsPage?(section: 'chats'): Promise<void>;
}

function Row({ title, info, children }: { title: string; info?: string; children: ReactNode }) {
	return <div className="setting-item">
		<div className="setting-item-info">
			<div className="setting-item-name">{title}</div>
			{info && <div className="setting-item-description">{info}</div>}
		</div>
		<div className="setting-item-control">{children}</div>
	</div>;
}

function NumberField({ label, value, min, max, disabled, onCommit }: {
	label: string; value: number; min: number; max: number; disabled?: boolean;
	onCommit: (value: number) => Promise<void> | void;
}) {
	const [text, setText] = useState(String(value));
	useEffect(() => { setText(String(value)); }, [value]);
	const parse = (raw: string): number | undefined => {
		const number = Number(raw);
		return Number.isSafeInteger(number) && number >= min && number <= max ? number : undefined;
	};
	return <Input type="number" aria-label={label} min={min} max={max} step={1} disabled={disabled}
		value={text} onChange={(event) => {
			const raw = event.currentTarget.value;
			setText(raw);
			const parsed = parse(raw);
			if (parsed !== undefined && parsed !== value) void Promise.resolve(onCommit(parsed)).catch(() => setText(String(value)));
		}} onBlur={() => { if (parse(text) === undefined) setText(String(value)); }} />;
}

function modelKey(choice: ModelChoice | null | undefined): string {
	return choice ? JSON.stringify([choice.providerId, choice.model]) : 'inherit';
}

function parseModelKey(key: string): ModelChoice | null {
	if (!key || key === 'inherit') return null;
	try {
		const value: unknown = JSON.parse(key);
		if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string') {
			return { providerId: value[0], model: value[1] };
		}
	} catch { /* 无效选项按沿用任务模型处理。 */ }
	return null;
}

export function MemorySettingsContent({ host, bridge, refreshHost, close }: {
	host: MemoryHost; bridge: MemorySettingsBridge; refreshHost?: () => void; close?: () => void;
}) {
	const [revision, refresh] = useState(0);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [rootDraft, setRootDraft] = useState(DEFAULT_MEMORY_ROOT);
	const settings = host.services.settings;
	const memory = normalizeMemorySettings(settings.memory);
	const retro = normalizeMemoryRetrospectiveSettings(settings.memory?.retrospective);
	const consolidation = normalizeMemoryConsolidationSettings(settings.memory?.consolidation);
	const recall = normalizeMemoryRecallSettings(settings.memory?.recall);
	const root = memory.root ?? DEFAULT_MEMORY_ROOT;
	const historical = memory.historicalRoots ?? [];
	const [retroStatus, setRetroStatus] = useState(() => host.services.memoryRetrospective?.status());
	useEffect(() => { setRootDraft(root); }, [root, revision]);
	useEffect(() => { setRetroStatus(host.services.memoryRetrospective?.status()); }, [host, revision]);

	const run = async (action: () => Promise<void>) => {
		if (busy) return;
		setBusy(true);
		setError('');
		try {
			await action();
			refresh(value => value + 1);
			await Promise.resolve(refreshHost?.());
		} catch (cause) {
			setError(memoryErrorText(cause));
		} finally { setBusy(false); }
	};
	const saveRetro = (update: Partial<MemoryRetrospectiveSettings>) => run(() => bridge.saveMemoryRetrospectiveSettings(update));
	const saveConsolidation = (update: Partial<MemoryConsolidationSettings>) => run(() => bridge.saveMemoryConsolidationSettings(update));
	const saveRecall = (update: Partial<MemoryRecallSettings>) => run(() => bridge.saveMemoryRecallSettings(update));
	const saveRoot = () => run(async () => {
		const next = rootDraft.trim();
		if (!next) { setError(tr('memory-root-required')); return; }
		await bridge.saveMemoryRoot(next);
		refreshHost?.();
	});
	const modelOptions = (() => {
		const result: { key: string; label: string; choice: ModelChoice }[] = [];
		const seen = new Set<string>();
		for (const [providerId, models] of Object.entries(settings.providerModels ?? {})) {
			const provider = settings.communication?.providerNames?.[providerId] ?? providerId;
			for (const model of models) {
				const type = host.services.communication?.models?.modelType?.(providerId, model);
				if (type !== undefined && type !== 'text') continue;
				const choice = { providerId, model };
				const key = modelKey(choice);
				if (seen.has(key)) continue;
				seen.add(key);
				result.push({ key, label: provider + ' / ' + model, choice });
			}
		}
		return result;
	})();
	const receiverInfo = retrospectiveReceiverDisplay(host, retro.model);
	const receiver = receiverInfo.label;
	const paused = Boolean(retroStatus?.paused || retro.paused);
	const service = host.services.memoryRetrospective;
	useEffect(() => {
		if (!service?.subscribe) return;
		return service.subscribe(() => setRetroStatus(service.status()));
	}, [service]);
	const masterEnabled = memory.enabled;
	const statusLine = !masterEnabled || !retro.enabled ? tr('memory-feedback-learning-off')
		: !retro.authorized ? tr('memory-feedback-learning-unauthorized')
			: paused ? tr('memory-feedback-learning-paused')
				: retroStatus?.quota ? tr('memory-feedback-learning-quota')
					: retroStatus?.processing ? tr('memory-retro-status-processing')
						: retroStatus && !retroStatus.active ? tr('memory-retro-status-inactive')
							: tr('memory-retro-status-active');
	const toggleAuthorized = async (checked: boolean) => {
		if (checked) {
			const ok = await confirmMemoryAction(host, tr('memory-retro-auth-title'),
				retro.model
					? tr('memory-retro-auth-confirm', {
						receiver: receiver + (receiverInfo.address ? ' · ' + receiverInfo.address : tr('memory-retro-receiver-address-unknown')),
						input: retro.maxInputBytes, day: retro.dailyLimit, month: retro.monthlyLimit,
					})
					: tr('memory-retro-auth-confirm-inherit', {
						input: retro.maxInputBytes, day: retro.dailyLimit, month: retro.monthlyLimit,
					}),
				tr('memory-retro-authorize'));
			if (!ok) return;
			await saveRetro({ authorized: true });
		} else await saveRetro({ authorized: false });
	};
	const pauseOrResume = (pause: boolean) => run(async () => {
		if (!service) throw new Error(tr('memory-retro-unavailable'));
		if (pause) await service.pause(); else await service.resume();
		await bridge.saveMemoryRetrospectiveSettings({ paused: pause });
		setRetroStatus(service.status());
	});
	const retryFailed = () => run(async () => {
		if (!service) throw new Error(tr('memory-retro-unavailable'));
		await service.retryFailed();
		setRetroStatus(service.status());
	});
	return <DialogLayout className="scribe-ui scribe-source-dialog scribe-memory-settings">
		<p className="scribe-source-help">{tr('memory-settings-intro')}</p>
		{error && <p className="scribe-source-help" role="alert">{error}</p>}
		<DialogBody>
			{bridge.saveMemoryV2Runtime && <Row title={tr('memory-v2-runtime')} info={tr('memory-v2-runtime-note')}>
				<Select aria-label={tr('memory-v2-runtime')} value={normalizeMemoryV2Settings(settings.memoryV2).runtime}
					disabled={busy} onValueChange={value => {
						if (value !== 'v2' || !bridge.saveMemoryV2Runtime || normalizeMemoryV2Settings(settings.memoryV2).runtime === 'v2') return;
						const save = bridge.saveMemoryV2Runtime.bind(bridge);
						void run(async () => {
							const ok = await confirmMemoryAction(host, tr('memory-v2-runtime'), selectUiText([
								'Selecting current memory stops legacy memory now. Reload the plugin to use the separate store. Review the master switch, import preview and model permissions in memory settings. No legacy files or permissions are imported automatically.',
								'选择当前记忆将立即停止旧版记忆服务。重新加载插件后使用独立的记忆库，请在记忆设置中核对总开关、导入预览和模型授权。不会自动导入旧文件或旧授权。',
								'選取目前記憶將立即停止舊版記憶服務。重新載入外掛後使用獨立的記憶庫，請在記憶設定中核對總開關、匯入預覽與模型授權。不會自動匯入舊檔案或舊授權。',
							]), tr('memory-v2-runtime-v2'));
							if (!ok) return;
							await save('v2');
							new Notice(tr('memory-v2-runtime-note'));
							close?.();
						});
					}}>
					<SelectOption value="legacy">{tr('memory-v2-runtime-legacy')}</SelectOption>
					<SelectOption value="v2">{tr('memory-v2-runtime-v2')}</SelectOption>
				</Select>
			</Row>}
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">{tr('memory-settings-general')}</div>
				<Row title={tr('long-term-memory')} info={tr('long-term-memory-description')}>
					<Switch aria-label={tr('long-term-memory')} checked={memory.enabled} disabled={busy}
						onCheckedChange={checked => void run(() => bridge.saveMemorySettings(checked))} />
				</Row>
				<Row title={tr('memory-settings-root')} info={tr('memory-settings-root-note')}>
					<Input value={rootDraft} disabled={busy} aria-label={tr('memory-settings-root')}
						onChange={event => setRootDraft(event.currentTarget.value)} />
					<Button size="sm" disabled={busy || rootDraft.trim() === root} onClick={() => void saveRoot()}>
						{tr('memory-settings-root-apply')}
					</Button>
				</Row>
				{historical.length > 0 && <p className="scribe-source-help">
					{tr('memory-settings-historical-roots', { roots: historical.join(' · ') })}
				</p>}
			</section>
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">{tr('memory-settings-recall')}</div>
				<Row title={tr('memory-settings-recall-budget')} info={tr('memory-settings-recall-budget-note')}>
					<NumberField label={tr('memory-settings-recall-budget')} value={recall.budgetTokens} min={200} max={20_000} disabled={busy}
						onCommit={value => saveRecall({ budgetTokens: value })} />
				</Row>
				<Row title={tr('memory-settings-recall-limit')} info={tr('memory-settings-recall-limit-note')}>
					<NumberField label={tr('memory-settings-recall-limit')} value={recall.limit} min={1} max={10} disabled={busy}
						onCommit={value => saveRecall({ limit: value })} />
				</Row>
				<Row title={tr('memory-settings-experience-budget')} info={tr('memory-settings-experience-budget-note')}>
					<NumberField label={tr('memory-settings-experience-budget')} value={recall.experienceBudgetTokens} min={200} max={50_000} disabled={busy}
						onCommit={value => saveRecall({ experienceBudgetTokens: value })} />
				</Row>
			</section>
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">
					{tr('memory-settings-retro')} <Badge tone={statusLine === tr('memory-retro-status-active') ? 'done' : 'neutral'}>{statusLine}</Badge>
				</div>
				<Row title={tr('memory-settings-auto-learn')} info={tr('memory-settings-auto-learn-note')}>
					<Switch aria-label={tr('memory-settings-auto-learn')} checked={retro.enabled && masterEnabled} disabled={busy || !masterEnabled}
						onCheckedChange={checked => void saveRetro({ enabled: checked })} />
				</Row>
				<Row title={tr('memory-retro-model')} info={tr('memory-retro-model-note')}>
					<Select aria-label={tr('memory-retro-model')} value={modelKey(retro.model)} disabled={busy}
						onValueChange={(value) => { if (typeof value === 'string') void saveRetro({ model: parseModelKey(value) }); }}>
						<SelectOption value="inherit">{tr('memory-retro-receiver-inherit')}</SelectOption>
						{retro.model && !modelOptions.some(item => item.key === modelKey(retro.model)) &&
							<SelectOption value={modelKey(retro.model)}>{tr('memory-retro-model-saved-unavailable', { model: retro.model.providerId + ' / ' + retro.model.model })}</SelectOption>}
						{modelOptions.map(item => <SelectOption key={item.key} value={item.key}>{item.label}</SelectOption>)}
					</Select>
				</Row>
				<Row title={tr('memory-retro-authorization')} info={retro.model
					? tr('memory-retro-auth-note-address', { receiver, address: receiverInfo.address || tr('memory-retro-receiver-address-unknown') })
					: tr('memory-retro-auth-note-inherit')}>
					<Switch aria-label={tr('memory-retro-authorization')} checked={retro.authorized && retro.enabled && masterEnabled} disabled={busy || !retro.enabled || !masterEnabled}
						onCheckedChange={checked => void toggleAuthorized(checked)} />
				</Row>
				<Row title={tr('memory-retro-daily-limit')}>
					<NumberField label={tr('memory-retro-daily-limit')} value={retro.dailyLimit} min={1} max={1_000} disabled={busy}
						onCommit={value => saveRetro({ dailyLimit: value })} />
				</Row>
				<Row title={tr('memory-retro-monthly-limit')}>
					<NumberField label={tr('memory-retro-monthly-limit')} value={retro.monthlyLimit} min={1} max={100_000} disabled={busy}
						onCommit={value => saveRetro({ monthlyLimit: value })} />
				</Row>
				<Row title={tr('memory-retro-max-input')} info={tr('memory-retro-max-input-note')}>
					<NumberField label={tr('memory-retro-max-input')} value={retro.maxInputBytes} min={64} max={500_000} disabled={busy}
						onCommit={value => saveRetro({ maxInputBytes: value })} />
				</Row>
				{retroStatus && <p className="scribe-source-help" role="status">
					{tr('memory-retro-status-line', {
						queue: retroStatus.queue.pending, retrying: retroStatus.queue.retrying, failed: retroStatus.queue.failed,
						day: retroStatus.usage.dayCalls, month: retroStatus.usage.monthCalls,
					})}
					{retroStatus.diagnostics.length > 0 && ' · ' + retroStatus.diagnostics.at(-1)!.message}
				</p>}
				<Row title={tr('memory-retro-control')} info={tr('memory-retro-control-note')}>
					<Button size="sm" disabled={busy || !service} onClick={() => void pauseOrResume(!paused)}>
						{paused ? tr('memory-retro-resume') : tr('memory-retro-pause')}
					</Button>
					{(retroStatus?.queue.failed ?? 0) > 0 && <Button size="sm" disabled={busy || !service}
						onClick={() => void retryFailed()}>{tr('memory-retro-retry-failed')}</Button>}
				</Row>
			</section>
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">{tr('memory-settings-consolidation')}</div>
				<Row title={tr('memory-settings-consolidation-enabled')} info={tr('memory-settings-consolidation-note')}>
					<Switch aria-label={tr('memory-settings-consolidation-enabled')} checked={consolidation.enabled} disabled={busy}
						onCheckedChange={checked => void saveConsolidation({ enabled: checked })} />
				</Row>
				<Row title={tr('memory-settings-skills-enabled')} info={tr('memory-settings-skills-note')}>
					<Switch aria-label={tr('memory-settings-skills-enabled')} checked={consolidation.skillsEnabled} disabled={busy || !consolidation.enabled}
						onCheckedChange={checked => void saveConsolidation({ skillsEnabled: checked })} />
				</Row>
			</section>
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">{tr('memory-settings-legacy')}</div>
				<Row title={tr('memory-legacy-title')} info={tr('memory-legacy-note')}>
					<Button size="sm" disabled={busy} onClick={() => openLegacyImportPreview(host, async () => {
						refresh(value => value + 1);
						await Promise.resolve(refreshHost?.());
					})}>{tr('memory-legacy-open')}</Button>
				</Row>
			</section>
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">{tr('memory-settings-original-search')}</div>
				<Row title={tr('memory-settings-original-search-title')} info={tr('memory-settings-original-search-note')}>
					{host.openOriginalSearchSettings && <Button size="sm" onClick={() => void host.openOriginalSearchSettings?.()}>
						{tr('memory-settings-original-search-open')}
					</Button>}
				</Row>
			</section>
		</DialogBody>
		<DialogActions>
			<Button disabled={busy} onClick={() => { refresh(value => value + 1); setRetroStatus(service?.status()); }}>
				{tr('refresh')}
			</Button>
			{close && <Button onClick={close}>{tr('close')}</Button>}
		</DialogActions>
	</DialogLayout>;
}

export function openMemorySettings(host: MemoryHost & MemorySettingsBridge, onChanged?: () => void) {
	openMemoryModal(host, tr('memory-settings-title'), 'scribe-memory-manager', (close) =>
		<MemorySettingsContent host={host} bridge={host} refreshHost={onChanged} close={close} />);
}

export function notifySettingsError(error: unknown) {
	new Notice(messageOf(error, tr('could-not-save-this-setting')));
}