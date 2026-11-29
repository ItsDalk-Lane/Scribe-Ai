import { NativeSlot, type NativeSlotProps } from '../src/ui/NativeSlot';
import { ControlSamples } from './ControlSamples';
import { DisplaySamples } from './DisplaySamples';
import { Button } from '../src/ui/Button';
import { DialogActions, DialogBody, DialogHeading, DialogLayout } from '../src/ui/DialogLayout';
import { useId, useState } from 'react';
import { Tab, TabList, TabPanel, Tabs } from '../src/ui/Tabs';
import { Icon } from '../src/ui/Icon';
import { SegmentedRadio, SegmentedRadioGroup } from '../src/ui/SegmentedRadio';
import { IconButton } from '../src/ui/IconButton';
import { Textarea } from '../src/ui/Textarea';

export function PrimitiveSamples({ report, mountNative }: { report: (message: string) => void; mountNative?: NativeSlotProps['mount'] }) {
	const id = useId();
	const [showNative, setShowNative] = useState(true);
	const [orientation, setOrientation] = useState<'horizontal' | 'vertical'>('horizontal');
	return <section><h3>共享组件</h3>
		<h4>图标</h4>
		<p><Icon name="search" size="sm"/> 16 像素&#x3000;<Icon name="search" size="md"/> 18 像素</p>
		<h4>图标按钮</h4>
		{(['default', 'ghost'] as const).map(variant => <p key={variant}>{variant === 'default' ? '普通' : '无底色'}
			{(['sm', 'md'] as const).map(size => <span key={size}>
				<IconButton icon="plus" size={size} variant={variant} aria-label="添加示例" onClick={() => report('添加示例')}/>{' '}
				<IconButton icon="plus" size={size} variant={variant} aria-label="添加示例" disabled/>{' '}
			</span>)}
		</p>)}
		<h4>多行输入框</h4>
		<p><label>三行文字<br/><Textarea rows={3} defaultValue={'第一行文字\n第二行可以编辑，窄栏时这段较长的文字会自动换行。'}/></label></p>
		<p><label>错误状态<br/><Textarea variant="error" rows={2}/></label></p>
		<p><label>禁用状态<br/><Textarea disabled rows={2} defaultValue="只供查看"/></label></p>
		<h4 id={id + '-tabs'}>标签页</h4>
		<SegmentedRadioGroup aria-labelledby={id + '-direction'}>
			<legend id={id + '-direction'}>标签排列方向</legend>
			<SegmentedRadio value="horizontal" checked={orientation === 'horizontal'} onChange={() => setOrientation('horizontal')}>横向</SegmentedRadio>
			<SegmentedRadio value="vertical" checked={orientation === 'vertical'} onChange={() => setOrientation('vertical')}>纵向</SegmentedRadio>
		</SegmentedRadioGroup>
		<Tabs defaultValue="first" orientation={orientation}>
			<TabList aria-labelledby={id + '-tabs'}>
				<Tab value="first">概览</Tab><Tab value="off" disabled>禁用页</Tab>
				<Tab value="last">用于检查窄栏和键盘焦点的长标签名称</Tab>
			</TabList>
			<TabPanel value="first">概览内容</TabPanel><TabPanel value="last">长标签内容</TabPanel>
		</Tabs>
		<h4>弹窗布局</h4>
		<DialogLayout>
			<DialogHeading>示例标题</DialogHeading>
			<DialogBody>这段较长的正文用于核对窄栏换行，以及正文与操作区的顺序。</DialogBody>
			<DialogActions>
			<Button onClick={() => report('取消示例')}>取消</Button>
			<Button variant="primary" onClick={() => report('确认示例')}>确认</Button>
			</DialogActions>
		</DialogLayout>
		<DisplaySamples report={report}/>
		<ControlSamples report={report}/>
		{mountNative && <><h4>宿主专用控件</h4>
			<Button aria-expanded={showNative} onClick={() => setShowNative(!showNative)}>{showNative ? '收起原生选择器' : '显示原生选择器'}</Button>
			{showNative && <NativeSlot mount={mountNative}/>}
		</>}
	</section>;
}
