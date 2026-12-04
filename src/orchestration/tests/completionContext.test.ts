import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeContext, type CompletionInput } from '../completion/context';

/** 用 @@ 标出光标位置，避免手写偏移。 */
function at(marked: string, title?: string): CompletionInput {
	const cursor = marked.indexOf('@@');
	assert.ok(cursor >= 0, '样例缺少光标标记');
	return { doc: marked.replace('@@', ''), cursor, docVersion: 1, ...(title && { title }) };
}

void test('模式判定按优先级取第一个命中', () => {
	assert.equal(analyzeContext(at('---\ntitle: x\n@@\n---\n正文')), null);
	assert.equal(analyzeContext(at('---\ntitle: x\n---\n@@'))?.mode, 'prose');
	assert.equal(analyzeContext(at('行内公式 $$x @@ y$$ 结束')), null);
	assert.equal(analyzeContext(at('```\nlet a = 1\n@@\n```'))?.mode, 'code');
	assert.equal(analyzeContext(at('~~~\n@@\n~~~'))?.fence, '~~~');
	assert.equal(analyzeContext(at('## Ti@@tle'))?.mode, 'heading');
	assert.equal(analyzeContext(at('hello @@world'))?.mode, 'inline');
	assert.equal(analyzeContext(at('| a | @@'))?.mode, 'table');
	assert.equal(analyzeContext(at('> @@'))?.mode, 'quote');
	assert.equal(analyzeContext(at('> [!note] @@'))?.mode, 'quote');
	assert.equal(analyzeContext(at('- @@'))?.mode, 'list');
	assert.equal(analyzeContext(at('- [ ] @@'))?.mode, 'list');
	assert.equal(analyzeContext(at('  1. @@'))?.mode, 'list');
	assert.equal(analyzeContext(at('2) @@'))?.mode, 'list');
	assert.equal(analyzeContext(at('普通段落 @@'))?.mode, 'prose');
	// #标签 没有空格，不是标题。
	assert.equal(analyzeContext(at('#标签 @@'))?.mode, 'prose');
	assert.equal(analyzeContext(at('   #### @@'))?.mode, 'heading');
});

void test('围栏内的光标记录围栏标记，闭合后回到普通模式', () => {
	const inside = analyzeContext(at('```ts\nconst a = 1\n@@'));
	assert.equal(inside?.mode, 'code');
	assert.equal(inside?.fence, '```');
	assert.deepEqual(inside?.stop, ['```']);
	assert.equal(analyzeContext(at('```\ncode\n```\n@@'))?.mode, 'prose');
});

void test('各模式的停止串与 token 上限', () => {
	assert.deepEqual(analyzeContext(at('正文@@'))?.stop, ['\n']);
	assert.equal(analyzeContext(at('正文@@'))?.maxTokens, 56);
	assert.deepEqual(analyzeContext(at('## @@'))?.stop, ['\n']);
	assert.equal(analyzeContext(at('## @@'))?.maxTokens, 32);
	assert.equal(analyzeContext(at('行中@@后面'))?.maxTokens, 40);
	assert.equal(analyzeContext(at('| a |@@'))?.maxTokens, 48);
});

void test('前文保留光标前的词间空格、缩进与换行', () => {
	const spaced = analyzeContext(at('hello @@'));
	assert.equal(spaced?.prefix, 'hello ');
	assert.equal(spaced?.lineBefore, 'hello ');
	const indented = analyzeContext(at('  @@'));
	assert.equal(indented?.prefix, '  ');
	const newline = analyzeContext(at('hello\n@@'));
	assert.equal(newline?.prefix, 'hello\n');
});

void test('前文起点对齐到预算内的段落起点，找不到就退回原始起点', () => {
	const aligned = analyzeContext(at('x'.repeat(500) + '\n\n' + 'y'.repeat(1600) + '@@'));
	assert.equal(aligned?.prefix, 'y'.repeat(1600));
	const fallback = analyzeContext(at('x'.repeat(1500) + '\n\n' + 'y'.repeat(600) + '@@'));
	assert.equal(fallback?.prefix.length, 2000);
	const short = analyzeContext(at('短文档@@'));
	assert.equal(short?.prefix, '短文档');
});

void test('前文按码点截取，不切断代理对', () => {
	const ctx = analyzeContext(at('😀'.repeat(2500) + '@@'));
	assert.equal([...(ctx?.prefix ?? '')].length, 2000);
	assert.ok(ctx?.prefix.startsWith('😀'));
	assert.ok(!/[\ud800-\udbff]$/u.test(ctx?.prefix ?? ''));
});

void test('开栏行在窗口之前时按距离扩展或补一行', () => {
	const near = analyzeContext(at('```ts\n' + 'x'.repeat(100) + '\n@@'));
	assert.ok(near?.prefix.startsWith('```ts\n'));
	const far = analyzeContext(at('```ts\n' + 'x'.repeat(5000) + '\n@@'));
	assert.ok(far?.prefix.startsWith('```ts\n'));
	assert.equal([...(far?.prefix ?? '')].length, 2000 + '```ts\n'.length);
});

void test('后文只裁远端，同一行的剩余内容永远保留', () => {
	const short = analyzeContext(at('光标@@后面还有一段'));
	assert.equal(short?.suffix, '后面还有一段');
	assert.equal(short?.suffixHead, '后面还有一段');
	assert.equal(short?.lineAfter, '后面还有一段');

	// 同一行剩余内容在预算内时不被裁掉，超预算才按窗口截断。
	const kept = analyzeContext(at('@@' + 'a'.repeat(300) + '\n' + 'b'.repeat(600)));
	assert.equal(kept?.suffix, 'a'.repeat(300));
	const over = analyzeContext(at('@@' + 'a'.repeat(600) + '\n\n远端段落'));
	assert.equal(over?.suffix, 'a'.repeat(500));

	const blank = analyzeContext(at('@@' + 'b'.repeat(200) + '\n\n' + 'c'.repeat(600)));
	assert.equal(blank?.suffix, 'b'.repeat(200) + '\n');
	assert.equal(blank?.suffixHead.length, 500);
});

void test('后文为空或仅空白时保留原样，交由发送层省略字段', () => {
	assert.equal(analyzeContext(at('结尾@@'))?.suffix, '');
	assert.equal(analyzeContext(at('结尾@@   '))?.suffix, '   ');
});

void test('标题上下文默认不注入，开启后拼在原文之前', () => {
	const doc = '# 主题\n\n## 小节\n\n' + 'x'.repeat(2500) + '@@';
	assert.equal(analyzeContext(at(doc))?.prefix.includes('# 主题'), false);
	const withHeadings = analyzeContext(at(doc, '笔记名'), { includeHeadingContext: true });
	assert.ok(withHeadings?.prefix.startsWith('# 笔记名\n'));
	assert.ok(withHeadings?.prefix.includes('## 小节\n\n'));
	assert.ok(withHeadings?.prefix.endsWith('x'.repeat(100)));
	assert.equal(analyzeContext(at('缓存恢复知识@@', '运行手册'), { includeHeadingContext: true })?.prefix, '# 运行手册\n\n缓存恢复知识');
});

void test('当前小节的相似开头需要唯一原句，代码、其他小节和相互冲突的内容都不作为线索', () => {
	const cue = '缓存失效后首先';
	const middle = '\n\n' + '归档内容已略。'.repeat(400) + '\n\n';
	const options = { includeHeadingContext: true };
	for (const before of [
		'## 其他小节\n' + cue + '重建索引。\n## 当前小节\n',
		'## 当前小节\n```text\n' + cue + '重建索引。\n```\n',
		'## 当前小节\n' + cue + '重建索引。\n' + cue + '停止写入。\n',
	]) {
		assert.ok(!analyzeContext(at(before + middle + cue + '@@'), options)?.prefix.includes('重建索引'));
	}
});

void test('非法光标返回 null', () => {
	assert.equal(analyzeContext({ doc: 'abc', cursor: -1, docVersion: 1 }), null);
	assert.equal(analyzeContext({ doc: 'abc', cursor: 9, docVersion: 1 }), null);
	assert.equal(analyzeContext({ doc: 'abc', cursor: 1.5, docVersion: 1 }), null);
});
