import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { diagnostics } from '../../communication/diagnostics';
import { nodeFetch } from '../../communication/nodeFetch';
import { createMcpConnection, McpAuthRequiredError } from '../external/mcpConnection';
import type { McpServerDraft } from '../external/mcpConfig';

type RPC = { id?: number; method: string; params?: Record<string, unknown> };
const tools = [{ name: 'echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }];
const initialize = { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true }, resources: {} },
	serverInfo: { name: 'fixture', version: '1.0.0' } };

function json(response: ServerResponse, value: unknown, status = 200) {
	response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

function reply(id: number | undefined, result: unknown) { return { jsonrpc: '2.0', id, result }; }

async function listen(t: TestContext, work: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
	const server = createServer((request, response) => {
		void Promise.resolve(work(request, response)).catch(() => response.destroy());
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise<void>((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections();
	}));
	const address = server.address();
	assert.ok(address && typeof address !== 'string');
	return `http://127.0.0.1:${address.port}`;
}

async function readBody(request: IncomingMessage): Promise<string> {
	request.setEncoding('utf8');
	let text = '';
	for await (const chunk of request) if (typeof chunk === 'string') text += chunk;
	return text;
}

function connect(t: TestContext, draft: Omit<McpServerDraft, 'id' | 'name' | 'enabled'>,
	callbacks: { openBrowser?: (url: string) => void; onToolsChanged?: () => void } = {},
) {
	let saved: string | undefined;
	const oauth = { read: () => saved, write: (value: string) => { saved = value; } };
	const connection = createMcpConnection({
		server: { id: 'fixture', name: 'fixture', enabled: true, startupTimeout: 2, ...draft },
		cwd: process.cwd(), clientInfo: { name: 'test', version: '1.0.0' }, signal: new AbortController().signal, oauth,
		openBrowser: callbacks.openBrowser ?? (() => assert.fail('unexpected OAuth browser window')),
		onClose: () => {}, onToolsChanged: callbacks.onToolsChanged ?? (() => {}),
	});
	t.after(() => connection.close());
	return { connection, oauth };
}

void test('MCP 连接显示服务商返回的认证原因，同时隐藏请求密钥', { timeout: 5_000 }, async (t) => {
	const key = 'fixture-mcp-key';
	const url = await listen(t, async (request, response) => {
		if (request.method === 'GET') { response.writeHead(405).end(); return; }
		const { id, method } = JSON.parse(await readBody(request)) as RPC;
		if (id === undefined) { response.writeHead(202).end(); return; }
		if (!request.headers.authorization) {
			json(response, { success: false, code: 1001, msg: '未收到 Authorization 参数' });
			return;
		}
		assert.equal(request.headers.authorization, `Bearer ${key}`);
		if (method === 'initialize') json(response, reply(id, initialize));
		else json(response, { success: false, code: 401, msg: `令牌无权访问 ${key}` });
	});
	const { connection: missing } = connect(t, { type: 'http', url });
	await assert.rejects(missing.start(), /1001.*未收到 Authorization 参数/);
	const { connection: rejected } = connect(t, { type: 'http', url, secrets: { bearerToken: `Bearer ${key}` } });
	await assert.rejects(rejected.start(), (error: Error) => {
		assert.match(error.message, /401.*令牌无权访问.*redacted/);
		assert.doesNotMatch(error.message, /fixture-mcp-key|invalid_union/);
		return true;
	});
});

void test('MCP keeps valid image and image resource blocks alongside text and URL references', { timeout: 5_000 }, async (t) => {
	const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
	const image = { type: 'image', mimeType: 'image/png', data: png };
	const resource = { uri: 'fixture://snapshot', mimeType: 'image/png', blob: png };
	const url = await listen(t, async (request, response) => {
		if (request.method === 'GET') { response.writeHead(405).end(); return; }
		const { id, method } = JSON.parse(await readBody(request)) as RPC;
		if (id === undefined) { response.writeHead(202).end(); return; }
		const result = method === 'initialize' ? initialize : method === 'tools/list' ? { tools }
			: method === 'resources/read' ? { contents: [resource] } : { content: [
				{ type: 'text', text: 'Preview' }, image, { type: 'resource', resource },
				{ type: 'resource_link', name: 'other', uri: 'https://images.example.com/image.png', mimeType: 'image/png' },
				{ ...image, data: 'invalid' },
			] };
		json(response, reply(id, result));
	});
	const { connection } = connect(t, { type: 'http', url });
	await connection.start();
	const signal = new AbortController().signal;
	const result = await connection.callTool('echo', {}, signal);
	assert.deepEqual(result.images, [image, image]);
	assert.match(result.content, /https:\/\/images\.example\.com\/image\.png/u);
	assert.deepEqual((await connection.readResource(resource.uri, signal)).images, [image]);
});

void test('MCP attributes overlapping requests on a reused connection to their own conversations', { timeout: 5_000 }, async (t) => {
	const sent: string[] = [];
	const url = await listen(t, async (request, response) => {
		if (request.method === 'GET') { response.writeHead(405).end(); return; }
		const { id, method, params } = JSON.parse(await readBody(request)) as RPC;
		if (id === undefined) { response.writeHead(202).end(); return; }
		if (method === 'initialize') { json(response, reply(id, initialize)); return; }
		if (method === 'tools/list') { json(response, reply(id, { tools })); return; }
		const text = (params?.arguments as { value: string }).value;
		sent.push(text);
		json(response, reply(id, { content: [{ type: 'text', text }] }));
	});
	const { connection } = connect(t, { type: 'http', url });
	await connection.start();
	// 复用真实连接时，在 SDK 已接收调用、HTTP 尚未发送之间撤销本次任务权限。
	let allowed = true;
	let checks = 0;
	const pending = connection.callTool('echo', { value: 'blocked' }, new AbortController().signal, 'chat-blocked', () => {
		checks++;
		if (!allowed) throw new Error('外发未获授权');
	});
	allowed = false;
	await assert.rejects(pending, /外发未获授权/u);
	assert.equal(checks, 1);
	assert.deepEqual(sent, []);
	const records = new Map<string, Set<string | undefined>>();
	diagnostics.useSink((owner, entry) => {
		const owners = records.get(entry.requestId) ?? new Set();
		owners.add(owner);
		records.set(entry.requestId, owners);
	});
	t.after(() => diagnostics.useSink(undefined));
	const cancelled = new AbortController();
	const abandoned = connection.callTool('echo', { value: 'cancelled' }, cancelled.signal, 'chat-cancelled');
	cancelled.abort();
	await assert.rejects(abandoned);
	const signal = new AbortController().signal;
	const results = await Promise.all([
		connection.callTool('echo', { value: 'first' }, signal, 'chat-one'),
		connection.callTool('echo', { value: 'second' }, signal, 'chat-two'),
	]);
	assert.deepEqual(results.map(result => result.content), ['first', 'second']);
	assert.deepEqual(sent.sort(), ['first', 'second']);
	assert.deepEqual([...records.values()].filter(owners => !owners.has(undefined)).flatMap(owners => [...owners]).sort(), ['chat-one', 'chat-two']);
	assert.ok([...records.values()].every(owners => owners.size === 1));
});

void test('MCP captures redacted server instructions and expands prompts only on explicit requests', { timeout: 5_000 }, async (t) => {
	const key = 'fixture-private-mcp-key';
	const requests: string[] = [];
	const url = await listen(t, async (request, response) => {
		if (request.method === 'GET') { response.writeHead(405).end(); return; }
		const { id, method, params } = JSON.parse(await readBody(request)) as RPC;
		if (id === undefined) { response.writeHead(202).end(); return; }
		requests.push(method);
		switch (method) {
			case 'initialize':
				json(response, reply(id, { ...initialize, capabilities: { prompts: {} }, instructions: `Read catalogue ${key}` }));
				break;
			case 'prompts/list':
				json(response, reply(id, { prompts: [{ name: 'notes', description: key, arguments: [{ name: 'title', required: true }] }] }));
				break;
			case 'prompts/get':
				assert.deepEqual(params, { name: 'notes', arguments: { title: 'Planning' } });
				json(response, reply(id, { messages: [{ role: 'assistant', content: { type: 'text', text: `Summarize Planning ${key}` } }] }));
				break;
			default: assert.fail(method);
		}
	});
	const { connection } = connect(t, { type: 'http', url, secrets: { bearerToken: key } });
	const server = await connection.start();
	assert.equal(server.instructions, 'Read catalogue [redacted]');
	assert.equal(server.prompts, true);
	assert.deepEqual(requests, ['initialize']);
	const signal = new AbortController().signal;
	assert.equal((await connection.listPrompts?.(signal))?.[0]?.description, '[redacted]');
	assert.equal(await connection.getPrompt?.('notes', { title: 'Planning' }, signal), 'Summarize Planning [redacted]');
	assert.deepEqual(requests, ['initialize', 'prompts/list', 'prompts/get']);
});

void test('Streamable HTTP paginates discovery and resources, handles updates, redacts secrets, and times out calls', { timeout: 5_000 }, async (t) => {
	let stream: ServerResponse | undefined;
	let notify!: () => void;
	const notified = new Promise<void>((resolve) => { notify = resolve; });
	const token = 'sample-bearer-value';
	let duplicate = false;
	const url = await listen(t, async (request, response) => {
		assert.equal(request.headers.authorization, `Bearer ${token}`);
		if (request.method === 'GET') {
			stream = response;
			response.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
			return;
		}
		const message = JSON.parse(await readBody(request)) as RPC;
		if (message.id === undefined) { response.writeHead(202).end(); return; }
		let result: unknown;
		switch (message.method) {
			case 'initialize': result = initialize; break;
			case 'tools/list': result = message.params?.cursor ? { tools: [{ ...tools[0], name: duplicate ? 'echo' : 'later' }] }
				: { tools: [{ ...tools[0], description: `Configured with ${token}` },
					{ name: 'private', inputSchema: { type: 'object', description: token } }], nextCursor: 'next' };
				break;
			case 'tools/call':
				if (message.params?.name === 'later') return;
				assert.deepEqual(message.params?.arguments, { i: 'legitimate' });
				result = { content: [{ type: 'text', text: token }], structuredContent: { tag: token }, isError: true };
				break;
			case 'resources/list': result = { resources: [{ uri: 'fixture://resource', name: 'resource' }] }; break;
			case 'resources/templates/list': result = { resourceTemplates: [{ uriTemplate: 'fixture://{id}', name: 'template' }] }; break;
			case 'resources/read': result = { contents: [{ uri: 'fixture://resource', text: 'note' }] }; break;
			default: assert.fail(message.method);
		}
		json(response, reply(message.id, result));
	});
	const { connection } = connect(t, { type: 'http', url, toolTimeout: 0.15, secrets: { bearerToken: token } }, { onToolsChanged: notify });
	const catalog = await connection.start();
	assert.deepEqual(catalog.tools.map(({ name }) => name), ['echo', 'later']);
	assert.equal(catalog.tools[0]?.description, 'Configured with [redacted]');
	assert.equal(catalog.resources, true);
	assert.ok(stream);
	stream.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`);
	await notified;
	const signal = new AbortController().signal;
	assert.deepEqual(await connection.callTool('echo', { i: 'legitimate' }, signal), { content: '[redacted]\n\n{"tag":"[redacted]"}', isError: true });
	assert.match((await connection.listResources(signal)).content, /fixture:\/\/\{id\}/);
	assert.equal((await connection.readResource('fixture://resource', signal)).content, 'fixture://resource\nnote');
	await assert.rejects(connection.callTool('later', {}, signal), /timed out/);
	duplicate = true;
	await assert.rejects(connection.listTools(signal), /duplicate tool names/);
});

void test('stdio launches a local server with arguments and closes it; legacy SSE supports its own request endpoint', { timeout: 5_000 }, async (t) => {
	const stdioScript = `const rl = require('node:readline').createInterface({input:process.stdin});
rl.on('line', (line) => { const msg = JSON.parse(line); if (msg.id === undefined) return;
const result = msg.method === 'initialize' ? ${JSON.stringify(initialize)} :
msg.method === 'tools/list' ? {tools:${JSON.stringify(tools)}} : {content:[{type:'text',text:process.argv.slice(1).join(' ')}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result})+'\\n'); });`;
	const { connection: stdio } = connect(t, { type: 'stdio', command: process.execPath,
		args: ['-e', stdioScript, 'from stdio', '--token='], secrets: { args: { '3': 'sample-stdio-secret' } } });
	assert.equal((await stdio.start()).tools[0]?.name, 'echo');
	assert.equal((await stdio.callTool('echo', {}, new AbortController().signal)).content, 'from stdio --token=[redacted]');
	await stdio.close();
	await assert.rejects(stdio.listTools(), /取消|aborted|尚未连接/i);

	let stream: ServerResponse | undefined;
	let received = 0;
	const url = await listen(t, async (request, response) => {
		assert.equal(request.headers['x-fixture'], 'same-origin');
		if (request.url === '/sse') {
			stream = response;
			response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('event: endpoint\ndata: /messages\n\n');
			return;
		}
		assert.equal(request.url, '/messages');
		const { id, method } = JSON.parse(await readBody(request)) as RPC;
		response.writeHead(202).end();
		if (method === 'tools/call') received++;
		if (id === undefined || method === 'tools/call') return;
		if (method === 'tools/list') assert.equal(request.headers['mcp-protocol-version'], initialize.protocolVersion);
		const result = method === 'initialize' ? initialize : { tools };
		stream?.write(`data: ${JSON.stringify(reply(id, result))}\n\n`);
	});
	const { connection: sse } = connect(t, { type: 'sse', url: `${url}/sse`, secrets: { headers: { 'x-fixture': 'same-origin' } } });
	assert.equal((await sse.start()).tools[0]?.name, 'echo');
	await assert.rejects(sse.callTool('echo', {}, AbortSignal.timeout(500), 'sse-denied', () => {
		throw new Error('外发未获授权');
	}), /外发未获授权/u);
	assert.equal(received, 0);
	await assert.rejects(sse.callTool('echo', {}, AbortSignal.timeout(50)), /aborted|timeout|取消|timed out/i);
	assert.equal((await sse.listTools())[0]?.name, 'echo');
});

void test('local MCP only inherits the launch environment and explicitly selected variables', { timeout: 5_000 }, async (t) => {
	const identity = ['HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'USERNAME', 'HOSTNAME', 'APPDATA', 'LOCALAPPDATA'];
	const configured = ['SCRIBE_MCP_FIXTURE', 'SCRIBE_MCP_TOKEN'];
	const names = [...identity, ...configured];
	const saved = names.map((name) => [name, process.env[name]] as const);
	for (const name of names) process.env[name] = `fixture-${name}`;
	t.after(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	const script = `const rl = require('node:readline').createInterface({input:process.stdin});
rl.on('line', (line) => { const msg = JSON.parse(line); if (msg.id === undefined) return;
const env = Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, process.env[name]]));
const result = msg.method === 'initialize' ? ${JSON.stringify(initialize)} : msg.method === 'tools/list' ? {tools:${JSON.stringify(tools)}} :
{content:[{type:'text',text:JSON.stringify({hasPath: Boolean(process.env.PATH), ...env})}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result})+'\\n'); });`;
	const hasPath = Boolean(process.env.PATH) || process.platform === 'darwin';
	const tokenVariable = process.platform === 'win32' ? 'scribe_mcp_token' : 'SCRIBE_MCP_TOKEN';
	for (const explicit of [[], ['HOME', ...configured]]) {
		const { connection } = connect(t, { type: 'stdio', command: process.execPath, args: ['-e', script], envVars: explicit,
			secrets: { env: { [tokenVariable]: 'fixture-linked-token' } } });
		await connection.start();
		const result = await connection.callTool('echo', {}, new AbortController().signal);
		const actual = JSON.parse(result.content) as Record<string, unknown>;
		// 新版 libuv 在 Windows 上会自行从父进程补回这两项，与传入的环境无关。
		if (process.platform === 'win32') for (const name of ['USERNAME', 'USERPROFILE']) delete actual[name];
		assert.deepEqual(actual, explicit.length
			? { hasPath, HOME: 'fixture-HOME', SCRIBE_MCP_FIXTURE: 'fixture-SCRIBE_MCP_FIXTURE', SCRIBE_MCP_TOKEN: '[redacted]' }
			: { hasPath, SCRIBE_MCP_TOKEN: '[redacted]' });
		await connection.close();
	}
});

void test('legacy SSE rejects a message endpoint on another origin before sending headers or a request', { timeout: 5_000 }, async (t) => {
	let outsideRequests = 0;
	const other = await listen(t, (_request, response) => { outsideRequests++; response.writeHead(202).end(); });
	const url = await listen(t, (_request, response) => {
		response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(`event: endpoint\ndata: ${other}/messages\n\n`);
	});
	const { connection } = connect(t, { type: 'sse', url, secrets: { bearerToken: 'fixture-only' } });
	await assert.rejects(connection.start(), /share the origin/);
	assert.equal(outsideRequests, 0);
});

for (const type of ['http', 'sse'] as const) void test(`OAuth over ${type} waits for explicit login, verifies state and PKCE, and stores credentials for reconnect`, { timeout: 8_000 }, async (t) => {
	const token = 'oauth-fixture-token';
	const replacementToken = 'oauth-fixture-replacement';
	let requiredToken = token;
	let refreshes = 0;
	let url: string;
	let expectedChallenge: string | null = null;
	let browser: Promise<void> | undefined;
	let stream: ServerResponse | undefined;
	url = await listen(t, async (request, response) => {
		if (request.url?.startsWith('/.well-known/oauth-protected-resource')) return json(response, { resource: `${url}/mcp`, authorization_servers: [url] });
		if (request.url === '/.well-known/oauth-authorization-server') {
			return json(response, { issuer: url, authorization_endpoint: `${url}/authorize`, token_endpoint: `${url}/token`,
				response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
		}
		if (request.url === '/token') {
			assert.equal(request.headers['x-fixture'], undefined);
			const body = new URLSearchParams(await readBody(request));
			if (body.get('grant_type') === 'refresh_token') {
				assert.equal(body.get('refresh_token'), 'oauth-fixture-refresh');
				refreshes++;
				return json(response, { access_token: replacementToken, token_type: 'Bearer' });
			}
			assert.equal(body.get('code'), 'code-123');
			assert.equal(createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url'), expectedChallenge);
			return json(response, { access_token: token, token_type: 'Bearer', refresh_token: 'oauth-fixture-refresh' });
		}
		if (request.headers.authorization !== `Bearer ${requiredToken}`) {
			response.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${url}/.well-known/oauth-protected-resource"` }).end();
			return;
		}
		if (request.method === 'GET') {
			if (type === 'http') { response.writeHead(405).end(); return; }
			stream = response;
			response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('event: endpoint\ndata: /messages\n\n');
			return;
		}
		const { id, method } = JSON.parse(await readBody(request)) as RPC;
		const result = reply(id, method === 'initialize' ? initialize : { tools });
		if (id === undefined || type === 'sse') {
			response.writeHead(202).end();
			if (id !== undefined) stream?.write(`data: ${JSON.stringify(result)}\n\n`);
			return;
		}
		json(response, result);
	});
	const { connection, oauth } = connect(t, { type, url: `${url}/mcp`, oauthClientId: 'fixture-client',
		oauthScopes: ['test:read'], secrets: { headers: { 'x-fixture': 'same-origin-only' } } }, {
		openBrowser(address) {
			browser = (async () => {
				const authorization = new URL(address);
				assert.equal(authorization.searchParams.get('client_id'), 'fixture-client');
				assert.equal(authorization.searchParams.get('scope'), 'test:read');
				expectedChallenge = authorization.searchParams.get('code_challenge');
				assert.ok(expectedChallenge);
				const callback = new URL(authorization.searchParams.get('redirect_uri') ?? '');
				assert.equal(callback.hostname, '127.0.0.1');
				callback.searchParams.set('code', 'code-123');
				callback.searchParams.set('state', 'wrong-state');
				const wrong = await nodeFetch(callback);
				assert.equal(wrong.status, 400);
				await wrong.body?.cancel();
				callback.searchParams.set('state', authorization.searchParams.get('state') ?? '');
				const result = await nodeFetch(callback);
				assert.equal(result.status, 200);
				await result.text();
			})();
		},
	});
	await assert.rejects(connection.start(), McpAuthRequiredError);
	assert.equal(Boolean(browser), false);
	assert.equal((await connection.login()).tools[0]?.name, 'echo');
	await browser;
	assert.match(oauth.read() ?? '', /oauth-fixture-token/);
	assert.equal(connection.redact(token), '[redacted]');
	requiredToken = replacementToken;
	assert.equal((await connection.listTools())[0]?.name, 'echo');
	assert.equal(refreshes, 1);
	assert.equal(connection.redact(replacementToken), '[redacted]');
});

void test('MCP structured results still enforce declared JSON Schema and referenced formats', { timeout: 5_000 }, async (t) => {
	const outputSchema = {
		type: 'object', required: ['link'], additionalProperties: false,
		properties: { link: { $ref: '#/definitions/link' } }, definitions: { link: { type: 'string', format: 'uri' } },
	};
	const url = await listen(t, async (request, response) => {
		if (request.method === 'GET') { response.writeHead(405).end(); return; }
		const { id, method, params } = JSON.parse(await readBody(request)) as RPC;
		if (id === undefined) { response.writeHead(202).end(); return; }
		const result = method === 'initialize' ? initialize : method === 'tools/list' ? { tools: [{ ...tools[0], outputSchema }] }
			: { content: [], structuredContent: params?.arguments };
		json(response, reply(id, result));
	});
	const { connection } = connect(t, { type: 'http', url });
	await connection.start();
	const signal = new AbortController().signal;
	assert.equal((await connection.callTool('echo', { link: 'https://example.com/' }, signal)).isError, false);
	await assert.rejects(connection.callTool('echo', { link: 'relative' }, signal), /does not match the tool's output schema/i);
	await assert.rejects(connection.callTool('echo', {}, signal), /does not match the tool's output schema/i);
});

void test('MCP 只展开已验证的整段 JSON，去重结构化副本并保留大整数、原文空格和普通文本', { timeout: 5_000 }, async (t) => {
	const structuredContent = { lines: ['原文  有  空格', '"带引号"'] };
	const invalid = '"[未完成]"';
	const literal = '"ordinary quoted string"';
	const number = '{"id":90071992547409931234,"cost":0.0100}';
	const url = await listen(t, async (request, response) => {
		if (request.method === 'GET') { response.writeHead(405).end(); return; }
		const { id, method } = JSON.parse(await readBody(request)) as RPC;
		if (id === undefined) { response.writeHead(202).end(); return; }
		const result = method === 'initialize' ? initialize : method === 'tools/list' ? { tools } : {
			structuredContent, content: [JSON.stringify(JSON.stringify(structuredContent, null, 2)), invalid, literal, JSON.stringify(number)]
				.map(text => ({ type: 'text', text })),
		};
		json(response, reply(id, result));
	});
	const { connection } = connect(t, { type: 'http', url });
	await connection.start();
	const result = await connection.callTool('echo', {}, new AbortController().signal);
	assert.equal(result.content, [JSON.stringify(structuredContent), invalid, literal, number].join('\n\n'));
});
