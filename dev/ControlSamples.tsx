import { Switch } from '../src/ui/Switch';
import { SegmentedRadio, SegmentedRadioGroup } from '../src/ui/SegmentedRadio';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { Calendar } from '../src/ui/Calendar';
import { DiscreteSlider } from '../src/ui/DiscreteSlider';
import { Checkbox } from '../src/ui/Checkbox';
import { IconButton } from '../src/ui/IconButton';
import { ListItem } from '../src/ui/ListItem';
import { makeSortable } from '../src/ui/host/sortable';

const levels = ['低', '中', '高'] as const;
const steps = ['读取资料', '整理要点', '核对来源', '写出总结'];

function mixed(node: HTMLInputElement | null) {
	if (node) node.indeterminate = true;
}

function SortableSample() {
	const [order, setOrder] = useState(steps);
	const list = useRef<HTMLUListElement>(null);
	useEffect(() => list.current ? makeSortable(list.current, { item: 'li', handle: 'button',
		onReorder: (moved, target) => setOrder((current) => {
			const next = current.filter((step) => step !== moved.dataset.sortId);
			next.splice(next.indexOf(target.dataset.sortId ?? ''), 0, moved.dataset.sortId ?? '');
			return next;
		}),
	}) : undefined, []);
	return <>
		<h4>拖动排序</h4>
		<ul ref={list} className="scribe-ui" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
			{order.map((step) => <ListItem key={step} data-sort-id={step}>
				<IconButton icon="grip-vertical" variant="ghost" size="sm" aria-label={'调整“' + step + '”的顺序'}/>{step}
			</ListItem>)}
		</ul>
		<output aria-live="polite">当前顺序：{order.join('、')}</output>
	</>;
}

const sampleListNames = ['顶层', '整理'] as const;
type SampleListName = typeof sampleListNames[number];
type SampleLists = Record<SampleListName, string[]>;

function SortableTreeSample() {
	const [lists, setLists] = useState<SampleLists>({ 顶层: ['读取资料', '整理', '写出总结'], 整理: ['要点', '来源'] });
	const root = useRef<HTMLUListElement>(null);
	const ownerOf = (current: SampleLists, id: string) => sampleListNames.find((name) => current[name].includes(id));
	const take = (current: SampleLists, owner: SampleListName, id: string): SampleLists =>
		({ ...current, [owner]: current[owner].filter((item) => item !== id) });
	useEffect(() => {
		const list = root.current;
		if (!list) return;
		const disposables: (() => void)[] = [];
		const wire = (container: HTMLElement) => disposables.push(makeSortable(container, {
			item: 'li', handle: 'button', tail: 'ul', inside: '[data-group]', exclude: 'ul',
			onReorder: (moved, target) => setLists(current => {
				const id = moved.dataset.sortId;
				const to = target.dataset.sortId;
				if (!id || !to) return current;
				const owner = ownerOf(current, id);
				if (!owner || ownerOf(current, to) !== owner) return current;
				const next = take(current, owner, id);
				next[owner].splice(current[owner].indexOf(to), 0, id);
				return next;
			}),
			onInside: (moved, target) => setLists(current => {
				const id = moved.dataset.sortId;
				if (!id || id === '整理' || target.dataset.sortId !== '整理') return current;
				const owner = ownerOf(current, id);
				if (!owner) return current;
				const next = take(current, owner, id);
				next.整理 = [...next.整理, id];
				return next;
			}),
			onOutside: moved => setLists(current => {
				const id = moved.dataset.sortId;
				if (!id) return current;
				const owner = ownerOf(current, id);
				if (!owner) return current;
				const next = take(current, owner, id);
				next.顶层 = [...next.顶层, id];
				return next;
			}),
		}));
		wire(list);
		for (const child of Array.from(list.querySelectorAll<HTMLElement>(':scope > ul'))) wire(child);
		return () => { for (const dispose of disposables) dispose(); };
	}, [lists]);
	const grip = (id: string) => <IconButton icon="grip-vertical" variant="ghost" size="sm" aria-label={'调整“' + id + '”的顺序'}/>;
	return <>
		<h4>跨层拖动（拖入组／拖出到顶层）</h4>
		<ul ref={root} className="scribe-ui" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
			{lists.顶层.map(id => <Fragment key={id}>
				<ListItem data-sort-id={id} data-group={id === '整理' ? '' : undefined}>{grip(id)}{id}</ListItem>
				{id === '整理' && <ul className="scribe-ui" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
					{lists.整理.map(child => <ListItem key={child} data-sort-id={child}>{grip(child)}{child}</ListItem>)}
				</ul>}
			</Fragment>)}
		</ul>
		<output aria-live="polite">当前结构：{lists.顶层.map(id => id === '整理' ? id + '（' + lists.整理.join('、') + '）' : id).join('、')}</output>
	</>;
}

export function ControlSamples({ report }: { report: (message: string) => void }) {
	const id = useId();
	const [level, setLevel] = useState(2);
	const [enabled, setEnabled] = useState(false);
	const [month, setMonth] = useState({ year: 2026, month: 10 });
	const [range, setRange] = useState<{ start?: string; end?: string }>({});
	return <>
		<h4>复选框</h4>
		{(['square', 'round'] as const).map(shape => <div key={shape}>
			<label><Checkbox shape={shape} onChange={e => report(e.currentTarget.checked ? '已勾选' : '已取消勾选')}/> {shape === 'square' ? '方形' : '圆形'}</label>{' '}
			<label><Checkbox shape={shape} defaultChecked/> 已选</label>{' '}
			<label><Checkbox shape={shape} disabled defaultChecked/> 禁用</label>
		</div>)}
		<label><Checkbox ref={mixed}/> 部分选中</label>
		<h4>离散滑块</h4>
		<label>级别 <DiscreteSlider max={levels.length} value={level} ticks={levels} aria-valuetext={levels[level - 1]}
			onChange={e => setLevel(e.currentTarget.valueAsNumber)}/></label>
		<output>当前级别：{levels[level - 1]}</output>
		<label>仅一个可选级别 <DiscreteSlider max={1} defaultValue={1} aria-valuetext="固定"/></label>
		<h4 id={id + '-segments'}>分段单选</h4>
		<SegmentedRadioGroup aria-labelledby={id + '-segments'}>
			<SegmentedRadio value="preview" defaultChecked onChange={() => report('预览')}>预览</SegmentedRadio>
			<SegmentedRadio value="off" disabled>禁用选项</SegmentedRadio>
			<SegmentedRadio value="edit" onChange={() => report('编辑')}>编辑较长的分段选项</SegmentedRadio>
		</SegmentedRadioGroup>
		<h4>开关（32 × 18 像素）</h4>
		<p><span id={id + '-switch'}>切换示例</span>{' '}
			<Switch aria-labelledby={id + '-switch'} checked={enabled} onCheckedChange={setEnabled}/>{' '}
			<output>{enabled ? '已开启' : '已关闭'}</output></p>
		<p><span id={id + '-switch-on'}>默认开启</span>{' '}<Switch aria-labelledby={id + '-switch-on'} defaultChecked/></p>
			<p><span id={id + '-switch-offline'}>禁用</span>{' '}<Switch aria-labelledby={id + '-switch-offline'} disabled/>{' '}
				<Switch aria-labelledby={id + '-switch-offline'} disabled defaultChecked/></p>
		<h4 id={id + '-calendar'}>月历</h4>
		<Calendar {...month} aria-labelledby={id + '-calendar'} label={`${month.year}年${month.month + 1}月`}
			weekdays={['日', '一', '二', '三', '四', '五', '六']} previousLabel="上一个月" nextLabel="下一个月" dayLabel={day => '日期 ' + day}
			value={range} max="2026-11-30" onMonthChange={(year, month) => setMonth({ year, month })}
			onSelect={(day) => setRange((current) => current.start !== undefined && current.end === current.start ? { start: current.start, end: day } : { start: day, end: day })}/>
		<output aria-live="polite">已选范围：{range.start ?? '无'} 至 {range.end ?? '无'}</output>
		<SortableSample/>
		<SortableTreeSample/>
	</>;
}
