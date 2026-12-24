import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promptText } from '../../orchestration/context/promptXml';
import { initializeLocalState } from '../../orchestration/storage/localState';
import { scribeDataPaths } from '../../orchestration/storage/paths';
import { testSecretStorage } from '../../orchestration/tests/testSecretStorage';
import { writeTools } from '../../tools/writeTools';
import type { Message, ModelRequest, ModelResponse, ModelStream } from '../../types';
import { emptyModelResponse, fakeStream, fixture, sessionsFor } from './agentFixture';

function model(respond: (request: ModelRequest) => ModelResponse | Promise<ModelResponse>) {
	return {
		stream(request: ModelRequest): ModelStream {
			const response = Promise.resolve().then(async () => {
				await request.beforeSend?.('https://model.test/chat');
				return respond(request);
			});
			return {
				async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
				result: () => response,
				cancel() {},
			};
		},
	};
}

async function preferences(cwd: string) {
	const paths = scribeDataPaths(cwd);
	await mkdir(paths.root);
	return initializeLocalState(paths.state, { secretStorage: testSecretStorage(), loadLocalStorage: () => null, saveLocalStorage: () => {} }, []);
}

const firstQuestion = (request: ModelRequest) => request.messages.find((message) => message.role === 'user' && message.content.startsWith('把总结保存到'))!;
const allText = (messages: Message[]) => messages.map(promptText).join('\n');

void test('显式输出路径规则与当时核验说明固定在原消息位置：历史与当时一致、去重，文件后来存在不改写，规则改版后失效', async t => {
	const { app, cwd } = await fixture(t);
	const state = await preferences(cwd);
	await state.saveDirectoryRulesTrust(true);
	await mkdir(join(cwd, 'drafts'));
	await writeFile(join(cwd, 'drafts', 'AGENTS.md'), '正文首行填写“初稿”。');
	app.vault.getFileByPath = (name) => existsSync(join(cwd, name)) ? { path: name } as ReturnType<typeof app.vault.getFileByPath> : null;
	app.vault.read = (file) => readFile(join(cwd, file.path), 'utf8');
	const instruction = '把总结保存到「drafts/new.md」，正文只写「初稿」。';
	const path = join(cwd, 'drafts', 'new.md');
	const requests: ModelRequest[] = [];
	let firstSession = true;
	const sessions = sessionsFor(app, model(async (request) => {
		requests.push(request);
		if (firstSession) {
			firstSession = false;
			return emptyModelResponse('', [{ id: 'write-1', name: 'Write', input: { file_path: 'drafts/new.md', content: '初稿\n正文' } }]);
		}
		return emptyModelResponse(requests.length === 2 ? '已写入。' : '已收到。');
	}), [writeTools], undefined, undefined, state);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const result = await sessions.submit({ instruction, conversationId: id, refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(await readFile(path, 'utf8'), '初稿\n正文');
	const firstRequest = requests[0]!;
	const firstMessage = firstQuestion(firstRequest);
	const firstText = promptText(firstMessage);
	assert.match(firstText, /The application has checked applicable rules for the explicitly specified output locations/u);
	assert.match(firstText, /At the time this request was sent, output location\(s\) \["drafts\/new\.md"\] did not yet exist as files/u, '文件不存在的核验只描述交付当时状态');
	assert.match(firstText, /<project-rules>\s+drafts\/AGENTS\.md[\s\S]*正文首行填写“初稿”。/u);
	assert.equal(allText(firstRequest.messages.filter((message) => message.promptSections?.some(({ text }) => text.includes('正文首行填写')))).split('正文首行填写“初稿”。').length - 1, 1, '本轮只交付一次规则');
	assert.equal(promptText(requests[1]!.messages.find((message) => message.role === 'user' && message.content.startsWith('把总结保存到'))!), firstText, '同任务后续步骤沿用同一份规则与当时核验说明');

	// 重启续聊：文件此时已存在，但历史与当时逐字节一致，规则只出现一次（不与普通目录检查点重复）。
	const next = await sessionsFor(app, model((request) => { requests.push(request); return emptyModelResponse('继续完成。'); }), [writeTools], undefined, undefined, state)
		.submit({ conversationId: id, instruction: '继续整理。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(next.status, 'done', next.error);
	const continued = requests.at(-1)!;
	const historyFirst = continued.messages.find((message) => message.role === 'user' && message.content.startsWith('把总结保存到'))!;
	assert.equal(promptText(historyFirst), firstText, '历史中的规则位置、当时核验说明与首次发送一致');
	const continuedText = allText(continued.messages);
	assert.equal(continuedText.split('正文首行填写“初稿”。').length - 1, 1, '历史与普通目录检查点去重');
	assert.match(continuedText, /At the time this request was sent/u, '已经存在的文件仍只说明当时状态');

	// 规则版本变化：旧位置失效撤下，不补发新版到旧位置。
	await writeFile(join(cwd, 'drafts', 'AGENTS.md'), '正文首行填写“新版初稿”。');
	const changedRuntime = sessionsFor(app, model((request) => { requests.push(request); return emptyModelResponse('完成。'); }), [writeTools], undefined, undefined, state);
	t.after(() => changedRuntime.dispose());
	const changedRun = await changedRuntime.submit({ conversationId: id, instruction: '再继续。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(changedRun.status, 'done', changedRun.error);
	assert.equal(requests.length, 4, 'changed request issued');
	const changedText = allText(requests.at(-1)!.messages);
	assert.doesNotMatch(changedText, /正文首行填写“初稿”。/u, '规则版本变化后旧规则撤下');
	assert.doesNotMatch(changedText, /正文首行填写“新版初稿”。/u, '不把新版规则补进旧位置');

	// 信任撤销：即使规则原文未变也不再回放。
	await writeFile(join(cwd, 'drafts', 'AGENTS.md'), '正文首行填写“初稿”。');
	await state.saveDirectoryRulesTrust(false);
	const untrusted = sessionsFor(app, model((request) => { requests.push(request); return emptyModelResponse('完成。'); }), [writeTools], undefined, undefined, state);
	t.after(() => untrusted.dispose());
	const untrustedRun = await untrusted.submit({ conversationId: id, instruction: '继续。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(untrustedRun.status, 'done', untrustedRun.error);
	assert.equal(requests.length, 5, 'untrusted request issued');
	assert.doesNotMatch(allText(requests.at(-1)!.messages), /正文首行填写“初稿”。/u, '信任撤销后不再回放旧目录规则');
});
