import { Switch } from '../src/ui/Switch';
import { SegmentedRadio, SegmentedRadioGroup } from '../src/ui/SegmentedRadio';
import { useId, useState } from 'react';
import { Calendar } from '../src/ui/Calendar';
import { DiscreteSlider } from '../src/ui/DiscreteSlider';
import { Checkbox } from '../src/ui/Checkbox';

const levels = ['低', '中', '高'] as const;

function mixed(node: HTMLInputElement | null) {
	if (node) node.indeterminate = true;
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
	</>;
}
