import { Spinner } from '../src/ui/Spinner';
import { EmptyState } from '../src/ui/EmptyState';
import { Button } from '../src/ui/Button';
import { ListItem } from '../src/ui/ListItem';
import { Badge } from '../src/ui/Badge';

export function DisplaySamples({ report }: { report: (message: string) => void }) {
	return <>
		<h4>徽标</h4>
		<p><Badge>来源</Badge>{' '}<Badge tone="active">进行中</Badge>{' '}<Badge tone="done">已完成</Badge>{' '}
			<Badge tone="stopped">已停止</Badge>{' '}<Badge tone="error">错误</Badge></p>
		<p><Badge>很长的引用文件名和来源标签在窄栏内可以完整换行</Badge></p>
		<h4>列表项</h4>
		<ol><ListItem>第一项 <Badge>来源</Badge></ListItem><ListItem aria-current="true">当前项，窄栏内可以换行的较长说明</ListItem></ol>
		<div role="list"><ListItem as="div">有独立操作的行&#x3000;<Button size="sm" onClick={() => report('列表行内操作')}>查看</Button></ListItem></div>
		<h4>空状态</h4>
		<EmptyState>列表中还没有项目。</EmptyState>
		<EmptyState as="div" role="status">找不到符合当前条件的项目，可以修改搜索条件再试一次。</EmptyState>
		<h4>加载指示</h4>
		<p role="status"><Spinner/> 正在加载示例</p>
	</>;
}
