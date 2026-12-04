import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const assetPath = resolve(import.meta.dirname, '..', 'src/skills/library/builtinSkillAssets.ts');

function loadBuiltinProvenance() {
	const source = readFileSync(assetPath, 'utf8');
	const pattern = /"name":\s*"([^"]+)",\s*"repository":\s*"([^"]+)",\s*"revision":\s*"([^"]+)",\s*"upstreamPath":\s*"([^"]+)"/gu;
	const entries = [...source.matchAll(pattern)].map(([, name, repository, revision, upstreamPath]) => ({
		name,
		repository,
		revision,
		upstreamPath: upstreamPath.replace(/^\/+|\/+$/gu, ''),
	}));
	assert.ok(entries.length > 0, '未能从内置技能清单中解析到任何技能条目。');
	return entries;
}

let cachedToken;
function resolveGithubToken() {
	if (cachedToken !== undefined) return cachedToken;
	const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
	if (fromEnv) {
		cachedToken = fromEnv.trim();
		return cachedToken;
	}
	try {
		cachedToken = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch {
		cachedToken = '';
	}
	return cachedToken;
}

function githubHeaders() {
	const headers = {
		'User-Agent': 'scribe-ai-builtin-skills-check',
		Accept: 'application/vnd.github+json',
	};
	const token = resolveGithubToken();
	if (token) headers.Authorization = `Bearer ${token}`;
	return headers;
}

async function fetchJson(url) {
	const response = await fetch(url, { headers: githubHeaders() });
	if (!response.ok) {
		const detail = await response.text().catch(() => '');
		throw new Error(`请求 GitHub 失败 (${response.status})：${url} ${detail.slice(0, 200)}`);
	}
	return response.json();
}

void test('all bundled built-in skills match the latest upstream revision on GitHub', async () => {
	const entries = loadBuiltinProvenance();
	const groups = new Map();
	for (const entry of entries) {
		const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/u.exec(entry.repository);
		assert.ok(match, `内置技能 ${entry.name} 的上游仓库地址不是有效的 GitHub 地址：${entry.repository}`);
		const slug = match[1];
		const key = `${slug}@${entry.revision}`;
		if (!groups.has(key)) groups.set(key, { slug, revision: entry.revision, items: [] });
		groups.get(key).items.push(entry);
	}

	const outdated = [];
	const branchCache = new Map();
	const treeCache = new Map();
	for (const { slug, revision, items } of groups.values()) {
		let defaultBranch = branchCache.get(slug);
		if (!defaultBranch) {
			const repo = await fetchJson(`https://api.github.com/repos/${slug}`);
			defaultBranch = repo.default_branch;
			assert.ok(defaultBranch, `无法获取仓库 ${slug} 的默认分支。`);
			branchCache.set(slug, defaultBranch);
		}
		const compare = await fetchJson(`https://api.github.com/repos/${slug}/compare/${revision}...${defaultBranch}`);
		const headSha = compare.commits?.at(-1)?.sha ?? compare.base_commit?.sha ?? defaultBranch;
		const files = Array.isArray(compare.files) ? compare.files : [];

		// 拉一次默认分支树核对目录是否存在，每个仓库最多只多花 1 次请求，不会触发限流。
		let treePaths = treeCache.get(slug);
		if (!treePaths) {
			const tree = await fetchJson(`https://api.github.com/repos/${slug}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`);
			treePaths = new Set((Array.isArray(tree.tree) ? tree.tree : []).map((node) => node.path));
			treeCache.set(slug, treePaths);
		}

		for (const item of items) {
			const prefix = `${item.upstreamPath}/`;
			const existsInHead = treePaths.has(item.upstreamPath) || [...treePaths].some((path) => path.startsWith(prefix));
			if (!existsInHead) {
				outdated.push(`${item.name}：上游目录 ${item.upstreamPath} 在 ${slug}@${defaultBranch} (${headSha.slice(0, 10)}) 已不存在或已迁移，需升级并重新打包内置技能。`);
				continue;
			}
			const changed = files.filter((file) => {
				const names = [file.filename, file.previous_filename].filter(Boolean);
				return names.some((name) => name === item.upstreamPath || name.startsWith(prefix));
			});
			if (changed.length > 0) {
				const list = changed.map((file) => `${file.status}:${file.filename}`).slice(0, 6).join(', ');
				outdated.push(`${item.name}：当前内置版本 ${revision.slice(0, 10)} 落后于上游最新提交 ${headSha.slice(0, 10)}（${changed.length} 个文件变更：${list}），需升级后重新打包进插件。`);
			}
		}
	}

	assert.equal(
		outdated.length,
		0,
		`发现 ${outdated.length} 个内置技能不是最新版本：\n- ${outdated.join('\n- ')}`,
	);
});
