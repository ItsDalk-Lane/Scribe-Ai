import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Icon } from '../../ui/Icon';
import { Input } from '../../ui/Input';
import { Popover } from '../../ui/Popover';
import { fitPopupToAvailableSpace } from '../../ui/host/usePopupBoundary';
import { tr } from '../locales/translate';

export function HookSkillPicker({ id, options, value, onChange, disabled }: {
	id: string;
	options: readonly { value: string; label: string; disabled?: boolean }[];
	value: readonly string[];
	onChange: (next: string[]) => void;
	disabled: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState('');
	const search = useRef<HTMLInputElement>(null);
	const fitPopup = useCallback((element: HTMLDivElement | null) => fitPopupToAvailableSpace(element, true), []);
	useEffect(() => {
		if (disabled) { setOpen(false); setQuery(''); }
	}, [disabled]);
	const label = tr('automation-hook-skills');
	const selected = new Set(value);
	const summary = options.filter(option => selected.has(option.value)).map(option => option.label).join('、');
	const matches = options.filter(option => option.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
	return <Popover ref={fitPopup} aria-label={label} className="scribe-hook-skill-popup" align="start" sideOffset={4}
		open={open && !disabled} initialFocus={search}
		onOpenChange={next => { setOpen(next); if (!next) setQuery(''); }}
		onAnchorHidden={() => { setOpen(false); setQuery(''); }}
		trigger={<Button id={id} disabled={disabled} className="scribe-hook-skill-trigger"
			aria-label={summary ? `${label} ${summary}` : label}>
			<span className="scribe-hook-skill-summary" title={summary || undefined}>{summary || tr('automation-hook-skills-select')}</span>
			{selected.size > 1 && <span className="scribe-hook-skill-count" aria-hidden="true">{selected.size}</span>}
			<Icon name={open && !disabled ? 'chevron-up' : 'chevron-down'} />
		</Button>}>
		<Input ref={search} aria-label={tr('automation-hook-skills-search')} placeholder={tr('automation-hook-skills-search')}
			value={query} onChange={event => setQuery(event.target.value)} />
		{matches.length > 0 ? <div className="scribe-hook-skill-list" role="group" aria-label={label}>
			{matches.map(option => <label key={option.value} className="scribe-ui-popup-item scribe-hook-skill-option">
				<Checkbox checked={selected.has(option.value)} disabled={option.disabled}
					onChange={event => onChange(event.target.checked ? [...value, option.value] : value.filter(id => id !== option.value))} />
				<span>{option.label}</span>
			</label>)}
		</div> : <p className="scribe-hook-skill-empty" role="status">{tr('automation-hook-skills-empty')}</p>}
	</Popover>;
}
