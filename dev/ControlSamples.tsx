import { Switch } from '../src/ui/Switch';
import { SegmentedRadio, SegmentedRadioGroup } from '../src/ui/SegmentedRadio';
import { useId, useState } from 'react';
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
	</>;
}
