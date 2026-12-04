import assert from 'node:assert/strict';
import test from 'node:test';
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
