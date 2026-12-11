import { DisclosureSummary } from '../../ui/Disclosure';
import { skillDiagnostic } from '../skills/skillDiagnostics';
import { skillDescription, skillSourceLabel } from '../skills/skillLabels';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Input } from '../../ui/Input';
import { ListItem } from '../../ui/ListItem';
import type { SkillScanIssue } from '../../skills/discovery';
import type { SkillInfo, SkillRegistry } from '../../types';
import { SkillMenuRow, skillMenuText } from './SkillTextArea';

export default function SlashSkillPanel({ registry, scope, onChoose }: {
	registry: SkillRegistry;
	scope: string[];
	onChoose: (item: SkillInfo) => void;
}) {
	const text = skillMenuText();
	const listLabel = useId();
	const [items, setItems] = useState<SkillInfo[]>();
	const [issues, setIssues] = useState<SkillScanIssue[]>([]);
	const [error, setError] = useState('');
	const [search, setSearch] = useState('');
	const [changing, setChanging] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const scopeKey = JSON.stringify(scope);

	useEffect(() => {
		let version = 0;
		const load = () => {
			const current = ++version;
			setError('');
			setItems(undefined);
			setIssues([]);
			void registry.inspect([], '', JSON.parse(scopeKey) as string[]).then((report) => {
				if (version === current) {
					setItems(report.items);
					setIssues(report.issues);
				}
			}, (cause: unknown) => {
				if (version === current) setError(cause instanceof Error ? cause.message : text.fail);
			});
		};
		const unsubscribe = registry.subscribe(load);
		load();
		return () => {
			version++;
			unsubscribe();
		};
	}, [scopeKey, refresh, registry, text.fail]);

	async function toggle(item: SkillInfo) {
		setChanging(true);
		try {
			await registry.setEnabled(item.id, !item.enabled);
			setRefresh((value) => value + 1);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : text.fail);
		} finally {
			setChanging(false);
		}
	}

	const term = search.toLowerCase();
	const matches = items?.filter((item) =>
		[item.name, item.displayName, skillDescription(item), skillSourceLabel(item)].some((part) => part?.toLowerCase().includes(term))) ?? [];

	return <>
		<Input className="scribe-skill-command-search" type="search" autoFocus aria-label={text.search} placeholder={text.search}
			value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
		{error && <p className="scribe-slash-panel-info" role="alert">{error} <Button className="scribe-skill-command-retry"
			onClick={() => setRefresh((value) => value + 1)}>{text.retry}</Button></p>}
		{!error && !items && <p className="scribe-slash-panel-info" role="status">{text.loading}</p>}
		{!error && items && !matches.length && <EmptyState className="scribe-skill-command-empty" role="status">{text.empty}</EmptyState>}
		{issues.length > 0 && <details className="scribe-skill-scan-notices">
			<DisclosureSummary>{text.issues} ({issues.length})</DisclosureSummary>
			<ul>{issues.map((issue) => <ListItem className="scribe-skill-command-notice" key={issue.path}>
				<strong>{issue.path}</strong><div>{skillDiagnostic(issue.reason)}</div>
			</ListItem>)}</ul>
		</details>}
		<span id={listLabel} hidden aria-label={text.choose} />
		<div className="scribe-skill-command-list" role="group" aria-labelledby={listLabel}>
			{matches.map((item) => <SkillMenuRow key={item.id} item={item} text={text} toggle choosing={changing}
				onChoose={onChoose} onToggle={(row) => void toggle(row)} />)}
		</div>
	</>;
}
