import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Input } from '../../ui/Input';
import { Checkbox } from '../../ui/Checkbox';
import { Select, SelectOption } from '../../ui/Select';
import { isModelAvailable } from '../../orchestration/settings/modelAvailability';
import type { NovelAssistant } from '../../orchestration/novel/assistant';
import { novelTools, novelToolField, type NovelRequest, type NovelTool } from '../../orchestration/novel/ai';
import { focusKey, notesOf, stepFields, stepKind } from '../../orchestration/novel/model';
import { fieldName, toolName } from './text';
import { nameOf } from './requests';
import { a } from './assistantCopy';

type OptionsProps = {
	ai: NovelAssistant;
	request: NovelRequest;
	onChange: (patch: Partial<NovelRequest>) => void;
	history: boolean;
	onHistory: (value: boolean) => void;
	onSettings?: () => void;
};

export function Options({ai, request, onChange, history, onHistory, onSettings}: OptionsProps) {
	const {settings, communication: {models}} = ai.services;
	const {book} = ai.desk;
	const {step, mode, noteId, field, tool} = request;
	const kind = stepKind[step];
	const many = ['person', 'scene', 'chapter', 'world'].includes(kind);
	const available = notesOf(book, kind);
	const people = notesOf(book, 'person');
	const scope = request.all ? 'all' : request.ids ? 'custom' : request.newCount ? 'add' : 'one';
	const tools = [...new Set<NovelTool>([...novelTools[step], 'rewrite', 'expand', 'shorten', 'brainstorm'])].filter(t => t !== 'review');
	const choices = Object.entries(settings.providerModels).flatMap(([providerId, names]) => names
		.filter(model => isModelAvailable(settings, {model, providerId}, models.modelType))
		.map(model => ({model, providerId})));
	const selected = choices.findIndex(c => c.model === (request.model ?? settings).model && c.providerId === (request.model ?? settings).providerId);
	const [manual, setManual] = useState('');
	const entry = available.find(n => n.id === noteId) ?? available[0];
	const fields = stepFields[step].filter(key => key !== 'kind');
	const drafting = mode === 'assist' || mode === 'full';
	return <div className="scribe-novel-params scribe-novel-form">
		{mode === 'memory' && request.newFact && <small>{a('factHelp')}</small>}
		{mode === 'review' && step === 10 && <label className="scribe-novel-check">
			<Checkbox checked={!!request.all} onChange={e => onChange({all: e.currentTarget.checked, selection: undefined,
				pov: undefined, ids: undefined, newCount: undefined, field: 'body'})}/>
			<span>{a('bookReview')}<small>{a('allowFuture')}</small></span>
		</label>}
		{mode === 'full' && many && <div className="scribe-novel-form">
			{available.length > 0 && <label>{a('scope')}
				<Select size="sm" value={scope} onValueChange={value => onChange({
					all: value === 'all', newCount: value === 'add' ? 1 : undefined,
					ids: value === 'custom' ? (entry ? [entry.id] : []) : undefined,
					noteId: value === 'add' ? undefined : entry?.id,
				})}>
					<SelectOption value="one">{a('one')}</SelectOption>
					{step !== 10 && <SelectOption value="all">{a('all')}</SelectOption>}
					{step !== 10 && <SelectOption value="custom">{a('custom')}</SelectOption>}
					<SelectOption value="add">{a('add')}</SelectOption>
				</Select>
			</label>}
			{scope === 'custom' && <div className="scribe-novel-pick">
				{available.map(n => <label className="scribe-novel-check" key={n.id}><Checkbox checked={request.ids?.includes(n.id)}
					onChange={e => onChange({ids: e.currentTarget.checked ? [...request.ids ?? [], n.id] : request.ids?.filter(id => id !== n.id)})}/>
					{nameOf(n)}<small>{n.path.slice(book.root.length + 1)}</small></label>)}
			</div>}
			{(scope === 'add' || !available.length) && step !== 10 && <label>{a('number')}
				<Input type="number" min={1} max={100} value={manual || String(request.newCount ?? 1)}
					onChange={e => {
						setManual(e.target.value);
						onChange({newCount: Math.max(1, Math.min(100, Math.trunc(Number(e.currentTarget.value))))});
					}} onBlur={() => setManual('')}/>
			</label>}
		</div>}
		{many && available.length > 1 && scope === 'one' && <label>{a('target')}
			<Select size="sm" value={entry?.id} onValueChange={id => { if (id) onChange({noteId: id, selection: undefined}); }}>
				{available.map(note => <SelectOption key={note.id} value={note.id} description={note.path.slice(book.root.length + 1)}>{nameOf(note)}</SelectOption>)}
			</Select></label>}
		{mode === 'assist' && <div className="scribe-novel-pair">
			<label>{a('tool')}<Select size="sm" value={tool ?? 'auto'} onValueChange={id => {
				const next = tools.find(item => item === id);
				onChange({tool: next, field: request.selection ? field : next ? novelToolField(step, next) : focusKey[step]});
			}}>
				<SelectOption value="auto">{toolName('assist')}</SelectOption>
				{tools.map(item => <SelectOption key={item} value={item}>{toolName(item)}</SelectOption>)}
			</Select></label>
			<label>{a('target')}<Select size="sm" value={field ?? focusKey[step]} onValueChange={key => {
				if (key) onChange({field: key, selection: key === field ? request.selection : undefined});
			}}>
				{fields.map(key => <SelectOption key={key} value={key}>{fieldName(key)}</SelectOption>)}
			</Select></label>
		</div>}
		{mode === 'full' && scope !== 'add' && <label className="scribe-novel-check">
			<Checkbox checked={!!request.fillOnly} onChange={e => onChange({fillOnly: e.currentTarget.checked})}/>{a('fill')}</label>}
		{drafting && <div className="scribe-novel-pair">
			<label>{a('count')}<Select size="sm" value={String(request.count ?? 1)} onValueChange={id => onChange({count: Number(id)})}>
				{[1, 2, 3].map(value => <SelectOption key={value} value={String(value)}>{String(value)}</SelectOption>)}
			</Select></label>
			<label>{a('creative')}<Select size="sm" value={request.creative ?? 'balanced'}
				onValueChange={v => onChange({creative: v === 'safe' || v === 'bold' ? v : 'balanced'})}>
				{(['safe', 'balanced', 'bold'] as const).map(value => <SelectOption key={value} value={value}>{a(value)}</SelectOption>)}
			</Select></label>
		</div>}
		{(step === 10 || step === 9) && people.length > 0 && mode !== 'memory' && !(mode === 'review' && request.all) && <label>{a('pov')}
			<Select size="sm" value={request.pov ?? ''} onValueChange={v => onChange({pov: v || undefined})}>
				<SelectOption value="">{a('inferred')}</SelectOption>
				{people.map(n => <SelectOption key={n.id} value={n.id} description={n.path}>{nameOf(n)}</SelectOption>)}
			</Select></label>}
		{(tool === 'brainstorm' || mode === 'review') && <label>{a('subtype')}
			<Input size="sm" placeholder={a('subtypeHint')} value={request.category ?? ''} onChange={e => onChange({category: e.target.value})}/>
		</label>}
		{mode === 'discuss' && <label className="scribe-novel-check"><Checkbox checked={history}
			onChange={event => onHistory(event.currentTarget.checked)}/>{a('showHistory')}</label>}
		{choices.length ? <label>{a('model')}<Select size="sm" value={String(selected)} placeholder={a('model')}
			onValueChange={index => onChange({model: choices[Number(index)]})}>
			{choices.map(({model, providerId}, i) =>
				<SelectOption key={i} value={String(i)} description={providerId}>{model}</SelectOption>)}
		</Select></label> : <small>{a('unconfigured')}</small>}
		{onSettings && <Button variant="ghost" size="sm" onClick={onSettings}><Icon name="settings-2"/>{a('settings')}</Button>}
	</div>;
}
