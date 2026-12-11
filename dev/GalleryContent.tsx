import { ConversationLinks, ConversationSourceLabel, CreatedConversationCard, SentConversationActivity } from '../src/interaction/components/ConversationCards';
import { createConversationActivity } from '../src/orchestration/conversationActivity';
import { QuestionCard } from '../src/interaction/components/QuestionCard';
import type { App } from 'obsidian';
import PastedImageThumbnail from '../src/interaction/components/PastedImageThumbnail';
import type { NativeSlotProps } from '../src/ui/NativeSlot';
import { Combobox } from '@base-ui/react/combobox';
import { useId, useRef, useState } from 'react';
import { isImeComposing } from '../src/interaction/composerKeyboard';
import { IconButton } from '../src/ui/IconButton';
import { AnnotationCard, AnnotationComposer } from '../src/ui/AnnotationCard';
import { Button } from '../src/ui/Button';
import { DisclosureSummary } from '../src/ui/Disclosure';
import { PrimitiveSamples } from './PrimitiveSamples';
import { Input } from '../src/ui/Input';
import { FolderSuggest } from '../src/ui/FolderSuggest';
import { keepComposition } from '../src/ui/host/popupKeyboard';
import { Menu, MenuItem, Submenu } from '../src/ui/Menu';
import { Popover } from '../src/ui/Popover';
import { RibbonMenu } from '../src/ui/RibbonMenu';
import { Select, SelectOption } from '../src/ui/Select';
import { SuggestionList, SuggestionPopover, SuggestionSearch } from '../src/ui/Suggestions';

const previewImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABICAIAAACGBWc0AAAAoklEQVR4nO3QQQ2AQBAEwVOGLRQhCg28+WNiEzqXSkZAT637eUd2nNfIaj2rFlTrAQQIECBAgAABAhQJqvUAAgQIECBAgAABigTVegABAgToV6Bdj031AAIECBAgQIAAAYoE1XoAAQIECBAgQIAARYJqPYAAAQIEqAy067GpHkCAAAECBAgQIECRoFoPIECAAAECBAgQoEhQrQcQIECAAIWBPua+A7qxqPirAAAAAElFTkSuQmCC';

const variants = { default: '普通', primary: '强调', ghost: '无底色', danger: '危险操作' } as const;
const longText = '这是一段用于检查窄面板中长文字显示的示例，最后几个字是「文本末尾」。';

function ButtonSamples({ report }: { report: (message: string) => void }) {
	return <section><h3>按钮</h3>
		<table>
			<thead><tr><th scope="col">变体</th><th scope="col">24 像素</th><th scope="col">30 像素</th>
				<th scope="col">禁用 24</th><th scope="col">禁用 30</th></tr></thead>
			<tbody>{(Object.keys(variants) as (keyof typeof variants)[]).map(variant => <tr key={variant}>
				<th scope="row">{variants[variant]}</th>
				{([false, true] as const).flatMap(disabled => (['sm', 'md'] as const).map(size => <td key={String(disabled) + size}>
					<Button variant={variant} size={size} disabled={disabled}
						onClick={() => report(variants[variant] + '按钮')}>{variants[variant]}</Button>
				</td>))}
			</tr>)}</tbody>
		</table>
		<details><DisclosureSummary>查看按钮说明</DisclosureSummary><p>用 Tab 切换按钮，按回车触发。</p></details>
		<p><IconButton icon="refresh-cw" aria-label="刷新示例" size="sm" onClick={() => report('刷新示例')}/>
			{' '}图标按钮的悬停提示应为“刷新示例”。</p>
	</section>;
}

const candidates = ['春天'];

function CandidateSample() {
	const [chosen, setChosen] = useState({ count: 0, value: '' });
	return <fieldset>
		<legend>组合输入与候选选择</legend>
		<Combobox.Root<string> items={candidates} inline autoHighlight filter={null} onValueChange={value => {
			if (value !== null) setChosen(previous => ({ count: previous.count + 1, value }));
		}}>
			<label>候选输入框<br/><Combobox.Input render={<Input/>} onKeyDown={keepComposition} onKeyUp={keepComposition}/></label>
			<Combobox.List>{(item: string) => <Combobox.Item key={item} value={item} className="scribe-ui-popup-item"
				render={(props, state) => <div {...props}>{item}{state.highlighted && <strong>（当前高亮）</strong>}</div>}/>}</Combobox.List>
		</Combobox.Root>
		<p>先按向下键高亮候选，再用拼音输入法输入 chun。按一次回车结束组字，再按一次回车选择候选。</p>
		<output aria-live="polite">选中次数 {chosen.count}，最近选中：{chosen.value || '无'}</output>
	</fieldset>;
}

function FolderSuggestSample() {
	const [folder, setFolder] = useState('');
	return <fieldset>
		<legend>目录建议输入框</legend>
		<label>保存目录<br/><FolderSuggest folders={['Attachments', 'Attachments/Photos', 'Projects', 'Projects/Notes', 'Archive']}
			value={folder} onChange={setFolder} placeholder="仓库相对目录"/></label>
		<p>点击输入框列出候选目录，弹窗外观应与宿主设置页的目录建议弹窗一致。自由文本始终有效，选定候选不提交表单。</p>
		<output aria-live="polite">当前目录：{folder || '无'}</output>
	</fieldset>;
}

function SharedSuggestionSample() {
	const id = useId();
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState('');
	const [selected, setSelected] = useState('');
	const candidate = '春天';
	const match = candidate.includes(query.trim());
	return <section aria-labelledby={id + '-heading'}>
		<h3 id={id + '-heading'}>共享候选</h3>
		<Button ref={setAnchor} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id + '-popup' : undefined}
			onClick={() => setOpen(!open)}>打开搜索候选</Button>
		{open && anchor && <SuggestionPopover id={id + '-popup'} labelId={id + '-heading'} dialog open anchor={anchor}
			onOpenChange={setOpen} passEscape={() => true}
			onKeyDown={event => {
				if (event.key !== 'Escape' || event.repeat || isImeComposing(event.nativeEvent)) return;
				event.preventDefault();
				event.stopPropagation();
				setOpen(false);
				anchor.focus();
			}}>
			<SuggestionSearch autoFocus aria-label="筛选候选" optionsId={id + '-list'} activeId={match ? id + '-item' : undefined}
				value={query} onChange={event => setQuery(event.currentTarget.value)}
				onKeyDown={event => {
					if (event.key === 'Enter' && match && !isImeComposing(event.nativeEvent)) {
						event.preventDefault();
						setSelected(candidate);
					}
				}}/>
			<SuggestionList id={id + '-list'} labelId={id + '-list-label'} aria-label="搜索结果">
				{match && <div id={id + '-item'} className="scribe-ui-popup-item" role="option" aria-selected="true"
					onClick={() => setSelected(candidate)}>{candidate}</div>}
			</SuggestionList>
			<output aria-live="polite">{selected}</output>
		</SuggestionPopover>}
	</section>;
}

function QuestionSample({ report }: { report: (message: string) => void }) {
	const [open, setOpen] = useState(false);
	return <section><h3>对话提问</h3>
		{open ? <QuestionCard questions={[
			{ header: '格式', question: '这次想用什么格式？', options: [
				{ label: '库内笔记', description: '适合继续编辑。' },
				{ label: '聊天回复', description: longText },
			] },
				{ header: '范围', question: '要纳入哪些资料？', multiSelect: true, options: [
					{ label: '近期笔记', description: '使用最近一周的材料。' },
					{ label: '关键摘要', description: '补充已整理好的摘要卡片。' },
				] },
		]} respond={(response) => {
			setOpen(false);
			report(response.status === 'ignored' ? '已忽略提问' : '已提交提问 ' + JSON.stringify(response.answers));
		}} /> : <Button onClick={() => setOpen(true)}>显示提问卡片</Button>}
	</section>;
}

function AnnotationSample() {
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	const [open, setOpen] = useState(false);
	const [value, setValue] = useState('补充本段数据的出处。');
	return <section>
		<h3>笔记批注</h3>
		<AnnotationCard kind="comment" kindLabel="评论" body={value} time="2026/12/5 10:15:36" onClick={() => setOpen(true)}/>
		<Button ref={setAnchor} aria-expanded={open} onClick={() => setOpen(!open)}>编辑评论示例</Button>
		{open && anchor && <AnnotationComposer anchor={anchor} aria-label="评论输入框" placeholder="写评论" aiLabel="生成评论"
			value={value} onChange={setValue} onGenerate={() => setValue('建议添加原始数据链接。')} onDismiss={() => setOpen(false)}/>}
	</section>;
}

function ConversationSamples({ report }: { report: (message: string) => void }) {
	const [shown, setShown] = useState(false);
	const [status, setStatus] = useState<'available' | 'archived' | 'deleted'>('available');
	const [expanded, setExpanded] = useState(false);
	const [activity] = useState(createConversationActivity);
	const id = 'gallery-conversation';
	return <section><h3>跨对话投递</h3>
		<Button aria-expanded={shown} onClick={() => setShown(!shown)}>显示样例</Button>
		{shown && <ConversationLinks.Provider value={{ activity, sourceId: id,
			conversations: status === 'deleted' ? [] : [{ id, title: '整理会议纪要', updatedAt: 1,
				latestReply: longText, archived: status === 'archived' ? true : undefined }],
			open: () => report(status === 'available' ? '打开会话' : status === 'archived' ? '聊天已归档' : '聊天已删除'),
		}}>
			<p><Button onClick={() => setStatus(status === 'available' ? 'archived' : status === 'archived' ? 'deleted' : 'available')}>
				切换目标状态
			</Button></p>
			<CreatedConversationCard id={id} />
			<SentConversationActivity row={{ kind: 'tool', id: 'sent', call: {
				id: 'sent', name: 'SendConversationMessage', input: { message: '请整理今天讨论的三个行动项。' },
			}, result: { callId: 'sent', content: JSON.stringify({ referenceOnly: true, id, status: 'started' }), isError: false } }}
			expanded={expanded} onToggle={() => setExpanded(!expanded)} running={false} />
			<div className="scribe-chat-message is-user">
				<ConversationSourceLabel source={{ conversationId: id, title: '整理会议纪要' }} />
				<span className="scribe-user-bubble">请整理今天讨论的三个行动项。</span>
			</div>
		</ConversationLinks.Provider>}
	</section>;
}

export function GalleryContent({ app, mountNative }: { app?: App; mountNative?: NativeSlotProps['mount'] } = {}) {
	const id = useId();
	const [narrow, setNarrow] = useState(false);
	const returnButton = useRef<HTMLButtonElement>(null);
	const [focus, setFocus] = useState('其他位置');
	const showFocus = (name: string) => ({ onFocus: () => setFocus(name), onBlur: () => setFocus('其他位置') });
	const [submitted, setSubmitted] = useState({ count: 0, value: '' });
	const [action, setAction] = useState({ count: 0, message: '' });
	const report = (message: string) => setAction(previous => ({ count: previous.count + 1, message }));
	return <>
		<ButtonSamples report={report}/>
		<p><Button aria-pressed={narrow} onClick={() => setNarrow(!narrow)}>窄栏模式（220 像素）</Button></p>
		<div style={{ width: narrow ? 'min(100%, 220px)' : undefined, overflow: narrow ? 'auto' : undefined }}>
			<section><h3>输入框</h3>
				<p><label>组合输入与回车提交（30 像素）<br/><Input onKeyDown={event => {
					if (event.key !== 'Enter' || isImeComposing(event.nativeEvent) || event.repeat) return;
					const value = event.currentTarget.value;
					setSubmitted(previous => ({ count: previous.count + 1, value }));
				}}/></label></p>
				<p><output aria-live="polite">提交次数 {submitted.count}，最近内容：{submitted.value || '无'}</output></p>
				<CandidateSample/>
				<FolderSuggestSample/>
				<SharedSuggestionSample/>
				<p><label>错误状态（24 像素）<br/><Input size="sm" variant="error" defaultValue="示例格式错误"/></label></p>
				<p><label>长文本<br/><Input defaultValue={longText}/></label></p>
				<p><label>禁用输入框<br/><Input disabled defaultValue="无法输入"/></label></p>
			</section>
			<section><h3>单选下拉</h3>
				<label id={id + '-select-label'} htmlFor={id + '-select'}>示例选项</label>{' '}
				<Select id={id + '-select'} aria-labelledby={id + '-select-label'} defaultValue="long"
					onValueChange={value => report(value === 'short' ? '简短选项' : '长文本选项')}>
					<SelectOption value="short">简短选项</SelectOption>
					<SelectOption value="off" disabled>禁用选项</SelectOption>
					<SelectOption value="long">{longText}</SelectOption>
				</Select>{' '}
				<Select size="sm" disabled aria-labelledby={id + '-disabled-label'} defaultValue="off">
					<SelectOption value="off">无法展开</SelectOption>
				</Select>{' '}<span id={id + '-disabled-label'}>禁用下拉框</span>
			</section>
			<section><h3>浮层</h3>
				<Popover trigger={<Button {...showFocus('普通浮层按钮')}>打开浮层</Button>}>
					<p>{longText}</p><Popover trigger={<Button>打开内层浮层</Button>}>
						<Button onClick={() => report('内层浮层操作')}>执行示例</Button>
					</Popover>
				</Popover>{' '}
				<Popover finalFocus={returnButton} trigger={<Button ref={returnButton} {...showFocus('外击回焦按钮')}>测试外击回焦</Button>}>
					<p>点击外面的空白测试区，检查焦点是否回到按钮。</p>
				</Popover>{' '}
				<Popover openOnHover initialFocus={false} finalFocus={false} trigger={<Button>悬停预览</Button>}>
					<p>预览时可检查输入框焦点是否保留。</p>
				</Popover>{' '}
				<Popover trigger={<Button disabled>禁用浮层按钮</Button>}>示例内容</Popover>
			</section>
			<section><h3>菜单</h3>
				<Menu trigger={<Button>打开菜单</Button>}>
					<MenuItem onClick={() => report('菜单操作')}>执行示例</MenuItem>
					<MenuItem disabled>禁用操作</MenuItem>
					<Submenu trigger={<div>更多操作</div>}>
						<MenuItem onClick={() => report('子菜单操作')}>{longText}</MenuItem>
					</Submenu>
				</Menu>{' '}
				<Menu disabled trigger={<Button>禁用菜单</Button>}><MenuItem>示例操作</MenuItem></Menu>
			</section>
			<section><h3>功能区快捷菜单</h3>
				<RibbonMenu icon="panel-left" label="Scribe Ai 菜单示例" actions={[
					{ icon: 'bot-message-square', label: '打开 Agent 对话', run: () => report('打开 Agent 对话') },
					{ icon: 'pencil', label: '评论与备注', run: () => report('评论与备注') },
					{ icon: 'chart-bar', label: '用量', run: () => report('用量') },
					{ icon: 'settings', label: '设置', run: () => report('设置') },
				]}/>
			</section>
			<QuestionSample report={report}/>
			<AnnotationSample/>
			<ConversationSamples report={report}/>
			<PrimitiveSamples report={report} mountNative={mountNative}/>
			{app && <section><h4>聊天图片缩略图</h4>
				<div className="scribe-context-chip">
					<PastedImageThumbnail app={app} source={previewImage} label="缩略图样例" fallback="缩略图未能加载"/>
				</div>
			</section>}
			<p tabIndex={0} {...showFocus('外部可聚焦目标')}>弹层外焦点测试区（无操作）</p>
			<p>下方空行是外击空白测试区。</p><p data-gallery-blank=""><br/></p>
			<p><output>当前测试焦点：{focus}</output></p>
		</div>
		<p><output aria-live="polite">操作次数 {action.count}，最近操作：{action.message || '无'}</output></p>
	</>;
}
