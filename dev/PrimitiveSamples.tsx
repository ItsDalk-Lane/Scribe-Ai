import { Icon } from '../src/ui/Icon';
import { IconButton } from '../src/ui/IconButton';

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
	</section>;
}
