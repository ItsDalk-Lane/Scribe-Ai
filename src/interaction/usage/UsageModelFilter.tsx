import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Menu, MenuItem, Submenu } from '../../ui/Menu';
import type { UsageProviderCount } from '../../orchestration/usageStats';
import { exactNumber } from './usageFormat';
import { useUsageLocale } from './usageLocale';

export interface UsageChoice { providerId?: string; model?: string }

function Row({ chosen, name, count, arrow }: { chosen: boolean; name: string; count: number; arrow?: boolean }) {
	return <>
		<span className="scribe-usage-menu-check">{chosen && <Icon name="check" />}</span>
		<span className="scribe-usage-menu-name">{name}</span>
		<span className="scribe-usage-menu-count">{exactNumber(count)}</span>
		<span className="scribe-usage-menu-arrow">{arrow && <Icon name="chevron-right" />}</span>
	</>;
}

/** 第一行的供应商与模型筛选：主菜单列供应商，子菜单列该供应商的模型，右侧数字是时间范围内的请求数。 */
export function UsageModelFilter({ value, providers, total, label, onChange }: {
	value: UsageChoice; providers: readonly UsageProviderCount[]; total: number; label: (providerId: string) => string;
	onChange: (next: UsageChoice) => void;
}) {
	const { text } = useUsageLocale();
	const name = (id: string) => label(id) || id;
	const caption = value.providerId === undefined ? text.providerTrigger : `${name(value.providerId)} · ${value.model ?? text.allModels}`;
	return <Menu trigger={<Button className="scribe-usage-filter" aria-label={`${text.providerTrigger}: ${caption}`}>
			<Icon name="list-filter" />
			<span className="scribe-usage-filter-label">{caption}</span>
			<Icon name="chevron-down" className="scribe-usage-chevron" />
		</Button>}
		side="bottom" align="start" sideOffset={6} className="scribe-usage-menu" aria-label={text.providerMenu}>
		<MenuItem className="scribe-usage-menu-item" onClick={() => onChange({})}>
			<Row chosen={value.providerId === undefined} name={text.allProviders} count={total} />
		</MenuItem>
		{providers.map((provider) => <Submenu key={provider.providerId}
			trigger={<div className="scribe-usage-menu-item"><Row chosen={value.providerId === provider.providerId} name={name(provider.providerId)} count={provider.requests} arrow /></div>}
			className="scribe-usage-submenu" aria-label={name(provider.providerId)}>
			<MenuItem className="scribe-usage-menu-item" onClick={() => onChange({ providerId: provider.providerId })}>
				<Row chosen={value.providerId === provider.providerId && value.model === undefined} name={text.allModels} count={provider.requests} />
			</MenuItem>
			{provider.models.map((model) => <MenuItem key={model.model} className="scribe-usage-menu-item"
				onClick={() => onChange({ providerId: provider.providerId, model: model.model })}>
				<Row chosen={value.providerId === provider.providerId && value.model === model.model} name={model.model} count={model.requests} />
			</MenuItem>)}
		</Submenu>)}
	</Menu>;
}
