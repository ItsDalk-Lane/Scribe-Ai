import assert from 'node:assert/strict';
import test from 'node:test';
import { attachmentFields, reuseAttachmentEvidence } from '../context/analysisReports';
import { fileAttachmentPath, fileAttachmentSources, fileParseKind, imageAttachmentPath, imageAttachmentSources } from '../context/fileAttachments';

void test('document attachments exclude PDFs and ordinary text references', () => {
	assert.equal(fileAttachmentPath({ path: 'report.pdf', kind: 'file' }), false);
	assert.equal(fileAttachmentPath({ path: 'brief.docx', kind: 'file' }), true);
	assert.equal(fileAttachmentPath({ path: 'slides.PPTX', kind: 'file' }), true);
	assert.equal(fileAttachmentPath({ path: '/tmp/scan.tiff', kind: 'file', addedExternal: true }), true);
	assert.equal(fileAttachmentPath({ path: '/tmp/scan.tiff', kind: 'file' }), false);
	assert.equal(fileAttachmentPath({ path: 'notes.md', kind: 'file' }), false);
	assert.equal(fileAttachmentPath({ path: 'image.png', kind: 'file' }), false);
	assert.equal(fileAttachmentPath({ path: 'projects.docx', kind: 'folder' }), false);
	assert.equal(fileAttachmentPath({ path: 'brief.docx', kind: 'file', lines: [1, 2] }), false);
	assert.equal(fileParseKind('brief.docx'), 'document');
	assert.equal(fileParseKind('scan.bmp'), 'image');
	assert.equal(fileParseKind('report.pdf'), 'pdf');
	assert.equal(fileParseKind('notes.md'), undefined);
});

void test('native images stay native by default and enter file parsing only when asked', () => {
	assert.equal(imageAttachmentPath({ path: 'photo.png', kind: 'file' }), true);
	assert.equal(imageAttachmentPath({ path: 'photo.webp', kind: 'file' }), true);
	assert.equal(imageAttachmentPath({ path: 'scan.bmp', kind: 'file' }), false);
	assert.equal(imageAttachmentPath({ path: 'brief.docx', kind: 'file' }), false);
	assert.equal(fileParseKind('photo.png'), 'image');
	assert.equal(fileParseKind('photo.webp'), 'image');
	const refs = [
		{ path: 'photo.png', kind: 'file' as const },
		{ path: 'scan.tiff', kind: 'file' as const },
		{ path: 'notes.md', kind: 'file' as const },
	];
	assert.deepEqual(imageAttachmentSources({ refs }), ['photo.png']);
	assert.deepEqual(fileAttachmentSources({ refs }, false), ['scan.tiff']);
	assert.deepEqual(fileAttachmentSources({ refs }, false, true), ['photo.png', 'scan.tiff']);
});

void test('file analysis sources include PDFs only when PDF parsing is unavailable', () => {
	const refs = [
		{ path: 'one.pdf', kind: 'file' as const },
		{ path: 'two.docx', kind: 'file' as const },
		{ path: 'three.bmp', kind: 'file' as const },
		{ path: 'notes.md', kind: 'file' as const },
	];
	assert.deepEqual(fileAttachmentSources({ refs }, false), ['two.docx', 'three.bmp']);
	assert.deepEqual(fileAttachmentSources({ refs }, true), ['one.pdf', 'two.docx', 'three.bmp']);
});

void test('中文附件证据按字段和出处复用，歧义、缺页码和换连接均回退', () => {
	const scope = 'current-version-and-connection';
	const item = (content: string, evidenceScopeKey = scope) => ({ key: 'previous', content, evidenceScopeKey });
	const records = [item('金额：300 元〔第3页〕\n到期日期：五月〔第2页〕')];
	for (const question of ['请列出每份附件的金额', '哪份合同的金额更高？', '这两份合同的金额合计是多少？']) {
		const fields = attachmentFields(question);
		assert.deepEqual(fields, ['金额']);
		assert.equal(reuseAttachmentEvidence(records, scope, fields)?.content, '金额：300 元〔第3页〕');
	}
	for (const question of ['列出 amount 和 rate，并计算 amount 的合计。', '列出每份附件的金额和税率，再计算金额合计。']) {
		assert.equal(attachmentFields(question).length, 2);
	}
	assert.deepEqual(attachmentFields('两份合同分别何时到期？'), ['到期日']);
	assert.deepEqual(attachmentFields('哪份合同先到期？并解释违约责任。'), []);
	for (const content of ['金额：400 元〔第3页〕', '金额：300 元〔第4页〕', '金额：300 元', '金额：300 元〔  〕', '金额：未知〔第3页〕',
		'金额：300 元〔第3页〕\n金额：300 元〔第3页〕']) {
		assert.equal(reuseAttachmentEvidence([...records, item(content)], scope, ['金额']), undefined);
	}
	assert.equal(reuseAttachmentEvidence(records, 'other', ['金额']), undefined);
	assert.equal(reuseAttachmentEvidence(records, scope, ['税率']), undefined);
	assert.equal(reuseAttachmentEvidence(records, scope, ['到期时间']), undefined);
});
