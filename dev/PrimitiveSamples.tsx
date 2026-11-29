import { Icon } from '../src/ui/Icon';
import { IconButton } from '../src/ui/IconButton';
import { Textarea } from '../src/ui/Textarea';

export function PrimitiveSamples({ report }: { report: (message: string) => void }) {
	return <section><h3>共享组件</h3>
		<h4>图标</h4>
		<p><Icon name="search" size="sm"/> 16 像素　<Icon name="search" size="md"/> 18 像素</p>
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
	</section>;
}
