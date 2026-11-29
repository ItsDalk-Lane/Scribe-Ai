import { Badge } from '../src/ui/Badge';

export function DisplaySamples() {
	return <>
		<h4>徽标</h4>
		<p><Badge>来源</Badge>{' '}<Badge tone="active">进行中</Badge>{' '}<Badge tone="done">已完成</Badge>{' '}
			<Badge tone="stopped">已停止</Badge>{' '}<Badge tone="error">错误</Badge></p>
		<p><Badge>很长的引用文件名和来源标签在窄栏内可以完整换行</Badge></p>
	</>;
}
