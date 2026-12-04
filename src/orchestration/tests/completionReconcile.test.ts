import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeContext, type CompletionContext } from '../completion/context';
import { reconcile } from '../completion/reconcile';

function ctx(marked: string): CompletionContext {
	const cursor = marked.indexOf('@@');
	const found = analyzeContext({ doc: marked.replace('@@', ''), cursor, docVersion: 1 });
	assert.ok(found, '样例位置不支持补全');
	return found;
}

const text = (marked: string, raw: string, finishReason = 'stop', options?: { clauseFallback?: boolean }) =>
	reconcile({ text: raw, finishReason }, ctx(marked), options);

void test('终止原因只接受 stop 与 length', () => {
	for (const reason of ['content_filter', 'insufficient_system_resource', 'aborted', null]) {
		assert.deepEqual(text('正文@@', '内容', reason as string), { discard: 'finish_reason' });
	}
	assert.deepEqual(text('正文@@', '内容', 'stop'), { text: '内容' });
	assert.deepEqual(text('正文@@', ''), { discard: 'empty' });
	assert.deepEqual(text('正文@@', '   '), { discard: 'empty' });
});

void test('清理回车、残留停止串与控制标记', () => {
	assert.deepEqual(text('正文@@', '第一行\r\n第二行'), { text: '第一行' });
	assert.deepEqual(text('正文@@', '第一段\n\n第二段'), { text: '第一段' });
	assert.deepEqual(text('正文@@', '内容<｜end▁of▁sentence｜>后面'), { text: '内容' });
});

void test('length 回退到最后一个句末边界', () => {
	assert.deepEqual(text('正文@@', '你好。再见', 'length'), { text: '你好。' });
	assert.deepEqual(text('正文@@', 'Hello world. Next', 'length'), { text: 'Hello world.' });
	assert.deepEqual(text('正文@@', '他说完。”后面', 'length'), { text: '他说完。”' });
	assert.deepEqual(text('**正文@@', '完成。**后面', 'length'), { text: '完成。**' });
	assert.deepEqual(text('正文@@', '没有边界', 'length'), { discard: 'no_boundary' });
	// 标题与行中模式不回退。
	assert.deepEqual(text('## @@', '标题。后面', 'length'), { discard: 'no_boundary' });
	assert.deepEqual(text('行中@@后面', '内容。后面', 'length'), { discard: 'no_boundary' });
	// 表格与代码只认换行。
	assert.deepEqual(text('| a |@@', '一句。另一句', 'length'), { discard: 'no_boundary' });
	assert.deepEqual(text('| a |@@', '| b |\n| c |', 'length'), { text: '| b |' });
	assert.deepEqual(text('```\n@@', 'code。more', 'length'), { discard: 'no_boundary' });
});

void test('小数、版本号、URL 与行首序号不被当成句末', () => {
	assert.deepEqual(text('正文@@', '值为 3.14', 'length'), { discard: 'no_boundary' });
	assert.deepEqual(text('正文@@', '版本 v1.2', 'length'), { discard: 'no_boundary' });
	assert.deepEqual(text('正文@@', '见 https://example.com/x. 说明', 'length'), { discard: 'no_boundary' });
	assert.deepEqual(text('正文@@', '1. 第一项', 'length'), { discard: 'no_boundary' });
});

void test('网址后的中文句号和英文缩写按各自的句末边界截断', () => {
	assert.deepEqual(text('正文@@', '参考 https://example.com。然后保存。'), { text: '参考 https://example.com。' });
	assert.deepEqual(text('正文@@', 'Use e.g. the existing cache. Then restart.'), { text: 'Use e.g. the existing cache.' });
});

void test('clauseFallback 开启后才退到分句标点', () => {
	assert.deepEqual(text('正文@@', '前半句，后半句', 'length'), { discard: 'no_boundary' });
	assert.deepEqual(text('正文@@', '前半句，后半句', 'length', { clauseFallback: true }), { text: '前半句，' });
});

void test('接缝：前文尾部空格、行首换行、末尾空白', () => {
	assert.deepEqual(text('hello @@', ' world'), { text: 'world' });
	assert.deepEqual(text('  @@', '内容'), { text: '内容' });
	assert.deepEqual(text('第一段\n@@', '\n第二段'), { text: '第二段' });
	assert.deepEqual(text('正文@@', '内容  \n'), { text: '内容' });
});

void test('剥掉补全开头对前文末尾的复述', () => {
	assert.deepEqual(text('前文末尾内容@@', '末尾内容继续'), { text: '继续' });
	assert.deepEqual(text('前文末尾内容@@', '   末尾内容  '), { discard: 'empty' });
	assert.deepEqual(text('前文末尾@@', '末尾继续'), { text: '末尾继续' });
});

void test('与后文重叠的闭合符号按原文索引剥离', () => {
	assert.deepEqual(text('[[链接@@]]', '文字]]'), { text: '文字' });
	assert.deepEqual(text('**粗体@@**', '内容**'), { text: '内容' });
	assert.deepEqual(text('`代码@@`', '内容`'), { text: '内容' });
	assert.deepEqual(text('函数(@@)', '参数)'), { text: '参数' });
	assert.deepEqual(text('abc@@abcdef', 'xyzabc'), { text: 'xyz' });
});

void test('重写后一句时只保留衔接部分，整体被后文包含则丢弃', () => {
	assert.deepEqual(text('abc@@下一句内容在这里', '衔接下一句内容在这里'), { text: '衔接' });
	assert.deepEqual(text('abc@@下一句内容在这里', '下一句内容'), { discard: 'duplicate_suffix' });
	assert.deepEqual(text('abc@@下一句内容在这里', '下一句内容在这里'), { discard: 'duplicate_suffix' });
});

void test('块级标记：#标签 与行内破折号不当块起点', () => {
	assert.deepEqual(text('正文@@', '#标签 内容'), { text: '#标签 内容' });
	assert.deepEqual(text('正文@@', '文字 - 连接'), { text: '文字 - 连接' });
});

void test('刚输入标记时剥离补全里重复的那一份，类型不同则丢弃', () => {
	assert.deepEqual(text('- @@', '- 新项目'), { text: '新项目' });
	assert.deepEqual(text('1. @@', '1. 新项目'), { text: '新项目' });
	assert.deepEqual(text('> @@', '> 引用'), { text: '引用' });
	assert.deepEqual(text('## @@', '## 标题'), { text: '标题' });
	assert.deepEqual(text('- @@', '1. 新项目'), { discard: 'block_conflict' });
});

void test('光标后还有字时补全带块标记一律丢弃', () => {
	assert.deepEqual(text('正文@@后面', '- 项目'), { discard: 'block_conflict' });
	assert.deepEqual(text('正文@@后面', '## 标题'), { discard: 'block_conflict' });
});

void test('行尾补全不能另起议题，空行可以沿用相邻块的标记', () => {
	assert.deepEqual(text('正文@@', '- 项目'), { discard: 'block_conflict' });
	assert.deepEqual(text('- 第一项@@', '- 第二项'), { discard: 'block_conflict' });
	assert.deepEqual(text('> 引用@@', '> 续'), { discard: 'block_conflict' });
	assert.deepEqual(text('- 第一项\n@@', '- 第二项'), { text: '- 第二项' });
	assert.deepEqual(text('- @@', '内容'), { text: '内容' });
	assert.deepEqual(text('##@@', '  ## 标题'), { text: ' 标题' });
	assert.deepEqual(text('- [ ] @@', '- [ ] 复核产物'), { text: '复核产物' });
});

void test('正文不生成代码块，代码模式可补多行并截到围栏之前', () => {
	assert.deepEqual(text('正文@@', '```js\ncode'), { discard: 'unclosed_fence' });
	assert.deepEqual(text('```\n@@', 'code\n```'), { text: 'code' });
	assert.deepEqual(text('```\n  @@\n```', 'run()\n  done()'), { text: 'run()\n  done()' });
});

void test('行内标记：新增未闭合则回退或丢弃，闭合前文则放行', () => {
	assert.deepEqual(text('正文@@', '未闭合 **粗体'), { text: '未闭合' });
	assert.deepEqual(text('正文@@', '[[链接'), { discard: 'unbalanced_markdown' });
	assert.deepEqual(text('**粗体@@', '内容**'), { text: '内容**' });
	assert.deepEqual(text('**粗体@@**', '内容'), { text: '内容' });
	assert.deepEqual(text('正文@@', '正常文字'), { text: '正常文字' });
	// 货币与单词内部的星号、下划线不误判。
	assert.deepEqual(text('正文@@', '价格 $100 和 snake_case_name'), { text: '价格 $100 和 snake_case_name' });
});

void test('引用、列表和表格的补全止于本行，表格可在不同行使用相同值', () => {
	assert.deepEqual(text('> 引用@@', '继续\n> 下一行'), { text: '继续' });
	assert.deepEqual(text('| a |@@', '| b |\n普通行'), { text: '| b |' });
	assert.deepEqual(text('- 第一项@@', '继续\n- 第二项\n普通行'), { text: '继续' });
	assert.deepEqual(text('| 周一 | @@\n| 周二 | 未开始 |', '未开始 |'), { text: '未开始 |' });
});

void test('正文只展示第一个句子，超长且无安全边界时丢弃', () => {
	assert.deepEqual(text('正文@@', '这是一句足够长的话。这是一句足够长的话。'), { text: '这是一句足够长的话。' });
	assert.deepEqual(text('正文@@', '短句。又写一句。'), { text: '短句。' });
	assert.deepEqual(text('正文@@', '𠀀'.repeat(121)), { discard: 'no_boundary' });
});
