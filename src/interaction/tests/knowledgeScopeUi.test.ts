import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_KNOWLEDGE_CATEGORIES } from '../../orchestration/knowledge';
import { formatReviewCost, formatUsd } from '../knowledgeFormat';
import {
	buildScopeTree,
	draftFromConfig,
	filterScopeTree,
	isExclusionBlocked,
	isFileExcluded,
	isFolderExcluded,
	isLargeScopeFolder,
	isScopeDirectoryBlocked,
	patchFromScopeDraft,
	previewScopeCounts,
	readVaultScopeFiles,
	scopeSearchExpandedFolders,
	toggleScopeExclusion,
	type KnowledgeScopeDraft,
} from '../knowledgeScopeUi';
import { DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS, normalizeKnowledgeRetrievalSettings, readKnowledgeRetrievalSettings } from '../../orchestration/knowledgeSettings';

const configDir = '.vault-config';
const options = { configDir, pluginDataDir: '.scribe-ai' };

function sampleDraft(overrides: Partial<KnowledgeScopeDraft> = {}): KnowledgeScopeDraft {
	return {
		scope: { kind: 'vault' },
		excludeDirectories: [],
		excludeFiles: [],
		categories: { ...DEFAULT_KNOWLEDGE_CATEGORIES },
		...overrides,
	};
}

void test('库内范围读取保留空目录并排除受保护、隐藏、记忆与非文档路径', () => {
	const vault = {
		configDir,
		getAllFolders: () => [
			{ path: '' }, { path: configDir }, { path: 'docs' }, { path: 'docs/sub' }, { path: 'docs/empty' },
			{ path: 'Scribe 记忆' }, { path: 'archive' },
		],
		getFiles: () => [
			{ path: 'docs/a.md' }, { path: 'docs/b.txt' }, { path: 'docs/sub/c.pdf' },
			{ path: 'archive/old.md' }, { path: 'Scribe 记忆/memo.md' }, { path: configDir + '/config.md' },
			{ path: 'docs/image.png' }, { path: 'docs/.hidden.md' },
		],
	};
	const entries = readVaultScopeFiles(vault);
	assert.deepEqual(entries.files, ['archive/old.md', 'docs/a.md', 'docs/b.txt', 'docs/sub/c.pdf']);
	assert.deepEqual(entries.folders, ['archive', 'docs', 'docs/empty', 'docs/sub']);
	const tree = buildScopeTree(entries.folders, entries.files);
	assert.deepEqual(tree.map((node) => node.path), ['archive', 'docs']);
	const docs = tree.find((node) => node.path === 'docs')!;
	assert.deepEqual(docs.children.map((node) => `${node.kind}:${node.path}`), [
		'folder:docs/empty', 'folder:docs/sub', 'file:docs/a.md', 'file:docs/b.txt',
	]);
	assert.equal(docs.children.find((node) => node.path === 'docs/empty')?.children.length, 0);
	const filtered = filterScopeTree(tree, 'sub');
	assert.deepEqual(filtered.map((node) => node.path), ['docs']);
	assert.deepEqual(filtered[0]!.children.map((node) => node.path), ['docs/sub']);
	assert.deepEqual(filterScopeTree(tree, 'a.md').flatMap((node) => node.children.map((child) => child.path)), ['docs/a.md']);
	assert.deepEqual(filterScopeTree(tree, 'not-found'), []);
});

void test('实时预览有效与排除数量，范围、类别、排除项和取消立即反映', () => {
	const files = [
		'docs/a.md', 'docs/b.txt', 'docs/sub/c.pdf', 'docs/sub/d.docx', 'archive/old.md',
		'Scribe 记忆/memo.md', configDir + '/config.md', 'docs/image.png',
	];
	const vault = previewScopeCounts(files, sampleDraft(), options);
	assert.deepEqual(vault, { total: 5, effective: 5, excluded: 0 });
	const directory = sampleDraft({ scope: { kind: 'directory', path: 'docs' } });
	assert.deepEqual(previewScopeCounts(files, directory, options), { total: 4, effective: 4, excluded: 0 });
	const excluded = toggleScopeExclusion(directory, { path: 'docs/sub', kind: 'folder' });
	assert.deepEqual(excluded.excludeDirectories, ['docs/sub']);
	assert.deepEqual(previewScopeCounts(files, excluded, options), { total: 4, effective: 2, excluded: 2 });
	const fileExcluded = toggleScopeExclusion(excluded, { path: 'docs/a.md', kind: 'file' });
	assert.deepEqual(fileExcluded.excludeFiles, ['docs/a.md']);
	assert.deepEqual(previewScopeCounts(files, fileExcluded, options), { total: 4, effective: 1, excluded: 3 });
	const category = sampleDraft({ scope: { kind: 'directory', path: 'docs' }, categories: { ...DEFAULT_KNOWLEDGE_CATEGORIES, text: false, pdf: false } });
	assert.deepEqual(previewScopeCounts(files, category, options), { total: 4, effective: 2, excluded: 2 });
	const restored = toggleScopeExclusion(fileExcluded, { path: 'docs/a.md', kind: 'file' });
	assert.deepEqual(restored.excludeFiles, []);
	const restoredFolder = toggleScopeExclusion(toggleScopeExclusion(directory, { path: 'docs/sub', kind: 'folder' }), { path: 'docs/sub', kind: 'folder' });
	assert.deepEqual(restoredFolder.excludeDirectories, []);
	assert.equal(isExclusionBlocked('docs', 'folder', directory), true);
	assert.equal(isExclusionBlocked('docs/sub', 'folder', directory), false);
	assert.equal(toggleScopeExclusion(directory, { path: 'docs', kind: 'folder' }).excludeDirectories.length, 0);
	assert.equal(isScopeDirectoryBlocked('docs/sub', { excludeDirectories: ['docs'] }), true);
	assert.equal(isScopeDirectoryBlocked('docs', { excludeDirectories: ['docs/sub'] }), false);
	assert.equal(isFolderExcluded('docs/sub/x', { excludeDirectories: ['docs/sub'] }), true);
	assert.equal(isFileExcluded('docs/a.md', { excludeDirectories: [], excludeFiles: ['docs/a.md'] }), true);
	const patch = patchFromScopeDraft(fileExcluded);
	assert.deepEqual(patch.scope, directory.scope);
	assert.deepEqual(patch.excludeFiles, ['docs/a.md']);
	const draft = draftFromConfig({ scope: directory.scope, excludeDirectories: ['docs/sub'], excludeFiles: ['docs/a.md'], categories: category.categories });
	assert.deepEqual(patchFromScopeDraft(draft), {
		scope: directory.scope, excludeDirectories: ['docs/sub'], excludeFiles: ['docs/a.md'], categories: category.categories,
	});
});

void test('检索偏好规范化并导出可读入口，费用格式化稳定', () => {
	assert.deepEqual(normalizeKnowledgeRetrievalSettings(undefined), DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS);
	assert.deepEqual(DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS, { allowModelSearch: true, defaultMode: 'fast', resultLimit: 5 });
	assert.deepEqual(normalizeKnowledgeRetrievalSettings({ allowModelSearch: false, defaultMode: 'deep', resultLimit: 20 }),
		{ allowModelSearch: false, defaultMode: 'deep', resultLimit: 20 });
	assert.deepEqual(normalizeKnowledgeRetrievalSettings({ allowModelSearch: 'no', defaultMode: 'slow', resultLimit: 21 }), DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS);
	assert.deepEqual(normalizeKnowledgeRetrievalSettings({ resultLimit: 0 }), DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS);
	assert.deepEqual(readKnowledgeRetrievalSettings({ knowledge: { allowModelSearch: false, defaultMode: 'deep', resultLimit: 1 } }),
		{ allowModelSearch: false, defaultMode: 'deep', resultLimit: 1 });
	assert.equal(formatReviewCost(null, null), undefined);
	assert.equal(formatReviewCost(0.0012, null), undefined);
	assert.equal(formatReviewCost(null, 0.0003), undefined);
	assert.equal(formatReviewCost(0.0012, 0.0003), formatUsd(0.0015));
	assert.match(formatUsd(0.0015), /^\$0\.0015/u);
	assert.equal(formatUsd(0), '$0');
});

void test('大目录默认折叠，搜索自动展开匹配路径，多级目录可查找', () => {
	const files = [
		...Array.from({ length: 40 }, (_, index) => `big/file-${index}.md`),
		'big/deep/target.md',
		'other/mid/deep/doc.txt',
	];
	const folders = ['big', 'big/deep', 'other', 'other/mid', 'other/mid/deep'];
	const tree = buildScopeTree(folders, files);
	const big = tree.find((node) => node.path === 'big')!;
	assert.equal(isLargeScopeFolder(big), true);
	assert.equal(isLargeScopeFolder(tree.find((node) => node.path === 'other')!), false);
	const shown = filterScopeTree(tree, 'target');
	assert.deepEqual(shown.map((node) => node.path), ['big']);
	const expanded = scopeSearchExpandedFolders(tree, 'target');
	assert.ok(expanded.has('big'));
	assert.ok(expanded.has('big/deep'));
	assert.equal(scopeSearchExpandedFolders(tree, 'big').has('big'), false, '大目录自身匹配时不强制展开');
	assert.ok(scopeSearchExpandedFolders(tree, 'doc').has('other/mid/deep'));
});