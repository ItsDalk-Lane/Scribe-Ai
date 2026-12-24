import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { ModelRequest, ToolCall } from '../../types';
import { emptyModelResponse, fixture } from './agentFixture';
import { ask, restart, scripted } from './deliveryFixture';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const changedPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2v5sAAAAASUVORK5CYII=';
const bytes = Buffer.from(png, 'base64');
const changedBytes = Buffer.from(changedPng, 'base64');
const reply = (content: string, calls: ToolCall[] = []) => emptyModelResponse(content, calls);
const loadImages = async (request: ModelRequest) => request.images
	? await request.images.load(new AbortController().signal) : undefined;
const imageCount = async (request: ModelRequest) => {
	const loaded = await loadImages(request);
	return loaded ? [...loaded.values()].reduce((sum, images) => sum + images.length, 0) : 0;
};
const savedDeliveries = async (runtime: ReturnType<typeof restart>, id: string) =>
	(await runtime.store.load(id)).runs.flatMap((run) => run.deliveries ?? []).filter((delivery) => delivery.kind === 'images');

void test('授权本地图片跨轮与重启按稳定引用和指纹回放，不存字节、不跨接收方，指纹变化或撤销不发送', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, 'photo.png'), bytes);
	const live1 = scripted([async (request) => {
		assert.equal(await imageCount(request), 1, '本轮图片正常加载');
		return reply('第一轮完成。');
	}]);
	const first = restart(app, { service: live1.service });
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '看图。', { refs: [{ path: 'photo.png', kind: 'file' }] });
	const deliveries = await savedDeliveries(first, id);
	assert.equal(deliveries.length, 1);
	assert.doesNotMatch(JSON.stringify(deliveries), new RegExp(`${png}|data:image`, 'u'), '交付记录只保存指纹，不保存图片字节');
	const frame = JSON.stringify(deliveries[0]!.credentials[0]?.fingerprint ?? '');
	assert.match(frame, /[a-f0-9]{64}/u);

	// 重启续聊：本地文件内容未变时按原位置与指纹恢复图片。
	const live2 = scripted([async (request) => {
		const loaded = await loadImages(request);
		const images = loaded ? [...loaded.values()].flat() : [];
		assert.equal(images.length, 1, '历史授权图片按指纹复核后回放');
		assert.equal(images[0]!.data, png);
		return reply('第二轮完成。');
	}]);
	const second = restart(app, { service: live2.service });
	t.after(() => second.sessions.dispose());
	await ask(second.sessions, id, '继续。');
	assert.equal(await savedDeliveries(second, id).then((list) => list.length), 1, '回放不重复写记录');

	// 跨接收方：换模型后不把旧图片发给新接收方。
	const live3 = scripted([async (request) => {
		assert.equal(await imageCount(request), 0, '跨模型接收方不回放旧图片');
		return reply('第三轮完成。');
	}]);
	const third = restart(app, { service: live3.service, settings: (settings) => { settings.model = 'another-model'; } });
	t.after(() => third.sessions.dispose());
	await ask(third.sessions, id, '继续。');

	// 文件内容变化：指纹不一致时安全跳过；删除文件同样不发送。
	await writeFile(join(cwd, 'photo.png'), changedBytes);
	const live4 = scripted([async (request) => {
		assert.equal(await imageCount(request), 0, '图片内容变化后不再回放旧图片');
		return reply('第四轮完成。');
	}]);
	const fourth = restart(app, { service: live4.service });
	t.after(() => fourth.sessions.dispose());
	await ask(fourth.sessions, id, '继续。');

	// 权限撤销：原文件内容即使未变，也不再回放图片。
	await writeFile(join(cwd, 'photo.png'), bytes);
	const live5 = scripted([async (request) => {
		assert.equal(await imageCount(request), 0, '读取权限撤销后不回放旧图片');
		return reply('第五轮完成。');
	}]);
	const fifth = restart(app, { service: live5.service, prepare(ctx) {
		ctx.permissions = { ...ctx.permissions, canRead: (path) => !path.endsWith('photo.png') };
	} });
	t.after(() => fifth.sessions.dispose());
	await ask(fifth.sessions, id, '继续。');
});

void test('工具图片跨轮按 toolCallId 与指纹回放，不挤占本轮图片配额', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, 'photo.png'), bytes);
	const live1 = scripted([
		reply('', [{ id: 'read-img', name: 'Read', input: { file_path: 'photo.png' } }]),
		async (request) => {
			assert.ok((await imageCount(request)) >= 1, '当前工具图片随本轮发送');
			return reply('第一轮完成。');
		},
	]);
	const first = restart(app, { service: live1.service });
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '读取图片。');
	const saved = await savedDeliveries(first, id);
	assert.ok(saved.at(-1)?.credentials.some((credential) => credential.role === 'tool' && credential.toolCallId === 'read-img'), '工具图片按调用编号与指纹记录');

	// 重启续聊：历史工具图片按调用编号、指纹与当前授权复核后原样回放。
	const liveToolReplay = scripted([async (request) => {
		const loaded = await loadImages(request);
		const images = loaded ? [...loaded.values()].flat() : [];
		assert.equal(images.length, 1, '历史工具图片按指纹复核后回放');
		assert.equal(images[0]!.data, png);
		return reply('查看完成。');
	}]);
	const toolReplay = restart(app, { service: liveToolReplay.service });
	t.after(() => toolReplay.sessions.dispose());
	await ask(toolReplay.sessions, id, '再看一下。');

	// 本轮有 12 张图片时优先占用全部配额，历史工具图片不挤掉本轮图片。
	const refs = await Promise.all(Array.from({ length: 12 }, async (_, index) => {
		const path = `current-${index}.png`;
		await writeFile(join(cwd, path), bytes);
		return { path, kind: 'file' as const };
	}));
	const live2 = scripted([async (request) => {
		const loaded = await loadImages(request);
		const images = loaded ? [...loaded.values()].flat() : [];
		assert.equal(images.length, 12, '本轮 12 张图片全部保留，历史图片不挤占配额');
		return reply('第二轮完成。');
	}]);
	const second = restart(app, { service: live2.service });
	t.after(() => second.sessions.dispose());
	await ask(second.sessions, id, '继续看这 12 张。', { refs });
});

void test('历史搜索与记忆写入等不可复核回执用一致安全省略说明，不泄漏原文', async t => {
	const { app } = await fixture(t);
	const memoryWrite: ToolCall = { id: 'mem-write', name: 'WriteMemory', input: { action: 'remember', category: 'preference', title: '偏好', summary: '私密偏好正文' } };
	const historySearch: ToolCall = { id: 'history-search', name: 'SearchChatHistory', input: { query: '旧事' } };
	const live = scripted([
		reply('', [memoryWrite]),
		reply('', [historySearch]),
		'第一轮完成。',
		async (request) => {
			const records = request.messages.filter((message) => message.role === 'tool' && (message.toolName === 'WriteMemory' || message.toolName === 'SearchChatHistory'));
			assert.ok(records.length >= 1, '历史里仍有工具回执位置');
			for (const record of records) {
				assert.match(record.content, /omitted|re-queried|unavailable/iu, '不可复核回执用一致安全说明');
			}
			assert.doesNotMatch(JSON.stringify(request.messages), /私密偏好正文/u, '不携带已写入记忆正文');
			return reply('第二轮完成。');
		},
	]);
	const runtime = restart(app, { service: live.service });
	t.after(() => runtime.sessions.dispose());
	const id = await runtime.sessions.createConversation();
	await ask(runtime.sessions, id, '记住我的偏好，顺便查一下旧事。');
	await ask(runtime.sessions, id, '继续。');
});

for (const which of ['new-model', 'revoked', 'changed', 'unchanged', 'never-delivered'] as const) {
	void test(`工具图片实际派发凭据：${which} 只在同接收方同权限且原文件未变时回放`, async t => {
		const { app, cwd } = await fixture(t);
		await writeFile(join(cwd, 'photo.png'), bytes);
		const first = scripted([
			reply('', [{ id: 'read-img', name: 'Read', input: { file_path: 'photo.png' } }]),
			async request => {
				// 模型通道真正加载图片时才会产生交付凭据；这里模拟真实视觉模型选入图片。
				if (which !== 'never-delivered') assert.equal(await imageCount(request), 1);
				return reply('ok');
			},
		]);
		const before = restart(app, { service: first.service });
		t.after(() => before.sessions.dispose());
		const id = await before.sessions.createConversation();
		await ask(before.sessions, id, '读取图片。');
		if (which === 'changed') await writeFile(join(cwd, 'photo.png'), changedBytes);
		let count = -1;
		const second = scripted([async request => {
			count = await imageCount(request);
			return reply('ok');
		}]);
		const after = restart(app, {
			service: second.service,
			settings: settings => { if (which === 'new-model') settings.model = 'another-model'; },
			prepare(ctx) {
				if (which === 'revoked') ctx.permissions = { ...ctx.permissions, canRead: path => !path.endsWith('photo.png') };
			},
		});
		t.after(() => after.sessions.dispose());
		await ask(after.sessions, id, '然后呢');
		assert.equal(count, which === 'unchanged' ? 1 : 0);
	});
}

for (const which of ['revoked', 'changed', 'kept'] as const) {
	void test(`用户历史图片在加载后、派发前发生变化时走重建且不发送旧图：${which}`, async t => {
		const { app, cwd } = await fixture(t);
		await writeFile(join(cwd, 'photo.png'), bytes);
		const first = scripted([async request => {
			assert.equal(await imageCount(request), 1);
			return reply('ok');
		}]);
		const before = restart(app, { service: first.service });
		t.after(() => before.sessions.dispose());
		const id = await before.sessions.createConversation();
		await ask(before.sessions, id, '图片。', { refs: [{ path: 'photo.png', kind: 'file' }] });

		const dispatched: number[] = [];
		const attempted: number[] = [];
		let revoked = false;
		const second = scripted(['ok', 'ok']);
		const stream = second.service.stream;
		second.service.stream = request => {
			let count = 0;
			const priorBeforeSend = request.beforeSend;
			const priorDispatch = request.onDispatch;
			request.beforeSend = async (...args) => {
				count = await imageCount(request);
				attempted.push(count);
				if (which === 'revoked') revoked = true;
				if (which === 'changed') await writeFile(join(cwd, 'photo.png'), changedBytes);
				return priorBeforeSend?.(...args);
			};
			request.onDispatch = async (...args) => {
				dispatched.push(count);
				return priorDispatch?.(...args);
			};
			return stream(request);
		};
		const after = restart(app, {
			service: second.service,
			prepare(ctx) {
				ctx.permissions = { ...ctx.permissions, canRead: path => !(revoked && path.endsWith('photo.png')) };
			},
		});
		t.after(() => after.sessions.dispose());
		await ask(after.sessions, id, '然后呢');
		assert.deepEqual(dispatched, which === 'kept' ? [1] : [0]);
		assert.deepEqual(attempted, which === 'kept' ? [1] : [1, 0]);
	});
}

for (const which of ['revoked', 'changed', 'tool-revoked', 'kept'] as const) {
	void test(`工具历史图片在加载后、派发前发生变化时走重建且不发送旧图：${which}`, async t => {
		const { app, cwd } = await fixture(t);
		await writeFile(join(cwd, 'photo.png'), bytes);
		const first = scripted([
			reply('', [{ id: 'read-img', name: 'Read', input: { file_path: 'photo.png' } }]),
			async request => {
				assert.equal(await imageCount(request), 1);
				return reply('ok');
			},
		]);
		const before = restart(app, { service: first.service });
		t.after(() => before.sessions.dispose());
		const id = await before.sessions.createConversation();
		await ask(before.sessions, id, '读取图片。');

		const dispatched: number[] = [];
		const attempted: number[] = [];
		let revoked = false;
		let toolBlocked = false;
		const second = scripted(['ok', 'ok']);
		const stream = second.service.stream;
		second.service.stream = request => {
			let count = 0;
			const priorBeforeSend = request.beforeSend;
			const priorDispatch = request.onDispatch;
			request.beforeSend = async (...args) => {
				count = await imageCount(request);
				attempted.push(count);
				if (which === 'revoked') revoked = true;
				if (which === 'tool-revoked') toolBlocked = true;
				if (which === 'changed') await writeFile(join(cwd, 'photo.png'), changedBytes);
				return priorBeforeSend?.(...args);
			};
			request.onDispatch = async (...args) => {
				dispatched.push(count);
				return priorDispatch?.(...args);
			};
			return stream(request);
		};
		const after = restart(app, {
			service: second.service,
			prepare(ctx) {
				const original = ctx.permissions;
				ctx.permissions = {
					...original,
					canRead: path => !(revoked && path.endsWith('photo.png')),
					canCallTool: tool => !(toolBlocked && tool.name === 'Read') && original.canCallTool(tool),
				};
			},
		});
		t.after(() => after.sessions.dispose());
		await ask(after.sessions, id, '然后呢');
		assert.deepEqual(dispatched, which === 'kept' ? [1] : [0]);
		assert.deepEqual(attempted, which === 'kept' ? [1] : [1, 0]);
	});
}
