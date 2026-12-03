import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Tab, TabList, TabPanel, Tabs } from '../ui/Tabs';
import { createHostContentRoot } from '../ui/host/createHostContentRoot';
import { setTooltip } from '../ui/host/tooltip';
import { tr } from './skills/dialog';
import { subagentSettingsText } from './subagentSettingsText';
import { uiText } from './uiText';
import { usageSettingsText } from './usage/usageSettingsText';

const SECTIONS = ['general', 'personalization', 'models', 'services', 'skills', 'subagents', 'mcp', 'usage', 'advanced'] as const;
export type SettingsSection = typeof SECTIONS[number];
const skillWarningLabelId = 'scribe-ai-settings-skills-warning-label';
const navigationKeys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];

function tabId(section: SettingsSection) { return 'scribe-ai-settings-tab-' + section; }
function panelId(section: SettingsSection) { return 'scribe-ai-settings-' + section; }

function SettingsTabButton({ value, selected, children }: {
	value: SettingsSection; selected: SettingsSection; children: ReactNode;
}) {
	const active = selected === value;
	return <Tab value={value} id={tabId(value)} aria-controls={panelId(value)} className="scribe-settings-tab"
		render={<div />} nativeButton={false} tabIndex={active ? 0 : -1}>
		{children}
	</Tab>;
}

export function mountSettingsTabs(host: HTMLElement, initial: SettingsSection, navigate: (section: SettingsSection) => void) {
	const root = createHostContentRoot(host);
	const text = uiText();
	const skillsTab = tr('技能', 'Skills');
	const servicesTab = tr('服务', 'Services');
	const subagentsTab = subagentSettingsText().tab;
	const usageTab = usageSettingsText().tab;
	let selected = initial;
	let navigationKey: KeyboardEvent | undefined;
	const render = () => root.render(<Tabs value={selected} onValueChange={(value: SettingsSection, details) => {
		// Pointer focus can commit a native field on blur. Switch only after its click.
		if (details.event.type === 'focusin' && !navigationKey?.defaultPrevented) {
			details.cancel();
			return;
		}
		navigate(value);
	}}>
		<div className="scribe-ui">
			<TabList className="scribe-settings-tabs" activateOnFocus
				aria-label={`${text.generalTab} / ${text.personalizationTab} / ${text.modelsTab} / ${servicesTab} / ${skillsTab} / ${subagentsTab} / MCP / ${usageTab} / ${text.advancedTab}`}
				onKeyDownCapture={event => {
					navigationKey = navigationKeys.includes(event.key) ? event.nativeEvent : undefined;
				}}
				onMouseDownCapture={() => { navigationKey = undefined; }}
				onFocus={() => { navigationKey = undefined; }}>
				<SettingsTabButton value="general" selected={selected}>{text.generalTab}</SettingsTabButton>
				<SettingsTabButton value="personalization" selected={selected}>{text.personalizationTab}</SettingsTabButton>
				<SettingsTabButton value="models" selected={selected}>{text.modelsTab}</SettingsTabButton>
				<SettingsTabButton value="services" selected={selected}>{servicesTab}</SettingsTabButton>
				<SettingsTabButton value="skills" selected={selected}>{skillsTab}<span id={skillWarningLabelId} role="img" hidden /></SettingsTabButton>
				<SettingsTabButton value="subagents" selected={selected}>{subagentsTab}</SettingsTabButton>
				<SettingsTabButton value="mcp" selected={selected}>MCP</SettingsTabButton>
				<SettingsTabButton value="usage" selected={selected}>{usageTab}</SettingsTabButton>
				<SettingsTabButton value="advanced" selected={selected}>{text.advancedTab}</SettingsTabButton>
			</TabList>
		</div>
		{SECTIONS.map(section => <TabPanel key={section} value={section} id={panelId(section)} aria-labelledby={tabId(section)}
			keepMounted hidden={selected !== section} tabIndex={-1}
			className={section === 'skills' ? 'scribe-settings-panel scribe-settings-skills-panel' : 'scribe-settings-panel'} />)}
	</Tabs>);
	flushSync(render);

	// Base UI owns the panel element. Its children belong to the native settings renderer.
	const panels = Object.fromEntries(SECTIONS.map(section =>
		[section, host.querySelector<HTMLDivElement>('#' + panelId(section))!])) as Record<SettingsSection, HTMLDivElement>;
	const tab = (section: SettingsSection) => host.querySelector<HTMLElement>('#' + tabId(section));
	const focus = (section: SettingsSection) => tab(section)?.focus({ preventScroll: true });
	return {
		panels,
		select(section: SettingsSection, moveFocus: boolean) {
			if (selected !== section) {
				selected = section;
				flushSync(render);
			}
			if (moveFocus) focus(section);
		},
		focus,
		updateSkillWarning(count: number) {
			const button = tab('skills');
			const label = button?.querySelector<HTMLElement>('#' + skillWarningLabelId);
			const warned = count > 0;
			if (!button?.isConnected || !label || button.classList.contains('has-skill-warning') === warned) return;
			button.classList.toggle('has-skill-warning', warned);
			// Obsidian uses aria-label for the tooltip. Keep the tab's full name in aria-labelledby.
			label.setAttribute('aria-label', count ? skillsTab + ' · ' + tr('部分技能加载失败', 'Some skills failed to load') : skillsTab);
			if (warned) button.setAttribute('aria-labelledby', label.id);
			else button.removeAttribute('aria-labelledby');
			setTooltip(button, count ? tr('部分技能加载失败', 'Some skills failed to load') : '');
		},
		unmount: root.unmount,
	};
}
