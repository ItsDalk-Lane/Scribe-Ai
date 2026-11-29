import { Checkbox } from '../src/ui/Checkbox';

function mixed(node: HTMLInputElement | null) {
	if (node) node.indeterminate = true;
}

export function ControlSamples({ report }: { report: (message: string) => void }) {
	return <>
		<h4>复选框</h4>
		{(['square', 'round'] as const).map(shape => <div key={shape}>
			<label><Checkbox shape={shape} onChange={e => report(e.currentTarget.checked ? '已勾选' : '已取消勾选')}/> {shape === 'square' ? '方形' : '圆形'}</label>{' '}
			<label><Checkbox shape={shape} defaultChecked/> 已选</label>{' '}
			<label><Checkbox shape={shape} disabled defaultChecked/> 禁用</label>
		</div>)}
		<label><Checkbox ref={mixed}/> 部分选中</label>
	</>;
}
