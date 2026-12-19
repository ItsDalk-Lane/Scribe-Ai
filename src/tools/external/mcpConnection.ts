import { observeOutbound } from '../../communication/outboundLog';
import { AsyncScope } from '../../runtime/asyncScope';
import { Buffer } from 'node:buffer';
import { delimiter, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { extractWWWAuthenticateParams, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { createNodeFetch, diagnosticFetch } from '../../communication/nodeFetch';
import { isSecureServiceUrl } from '../../communication/serviceAddress';
import type { ImageToolOutput } from '../../types';
import { decodeToolImage, MAX_IMAGES, MAX_REQUEST_IMAGE_BYTES } from '../support/imageData';
import { LegacyMcpStream } from './legacyMcpStream';
import { mcpArgumentSecretValues, restoreMcpArgumentSecrets } from './mcpArgumentSecrets';
import type { McpServerDraft } from './mcpConfig';
import { loginMcpOAuth, McpAuthRequiredError, oauthSecretValues, oauthTargetAllowed, oauthURLAllowed, savedOAuthProvider } from './mcpOAuth';
import type { McpOAuthChallenge, McpOAuthStorage } from './mcpOAuth';

export { McpAuthRequiredError };

export interface McpToolInfo {
	name: string;
	description?: string;
	inputSchema: Record<string, unknown>;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; title?: string };
}

export interface McpPromptInfo {
	name: string;
	title?: string;
	description?: string;
	arguments?: { name: string; description?: string; required?: boolean }[];
}

interface Catalog {
	tools: McpToolInfo[];
	version?: string;
	resources: boolean;
	instructions?: string;
	prompts?: boolean;
}

interface CallResult extends ImageToolOutput {
	isError: boolean;
}

export interface McpConnection {
	/** 只由本地连接实现声明。所有实际派发前都会调用 verify。 */
	readonly reportsDispatch?: true;
	start(): Promise<Catalog>;
	login(): Promise<Catalog>;
	listTools(signal?: AbortSignal): Promise<McpToolInfo[]>;
	callTool(name: string, args: Record<string, unknown>, signal: AbortSignal, diagnosticOwner?: string, verify?: () => void): Promise<CallResult>;
	listResources(signal: AbortSignal, diagnosticOwner?: string, verify?: () => void): Promise<CallResult>;
	readResource(uri: string, signal: AbortSignal, diagnosticOwner?: string, verify?: () => void): Promise<CallResult>;
	listPrompts?(this: void, signal: AbortSignal): Promise<McpPromptInfo[]>;
	getPrompt?(this: void, name: string, args: Record<string, string>, signal: AbortSignal, diagnosticOwner?: string): Promise<string>;
	redact(text: string): string;
	close(): Promise<void>;
}

interface ConnectionOptions {
	beforeDispatch?: () => void;
	diagnosticOwner?: string;
	server: McpServerDraft;
	cwd: string;
	clientInfo: { name: string; version: string };
	signal: AbortSignal;
	oauth: McpOAuthStorage;
	openBrowser(this: void, url: string): void;
	onClose(this: void, error?: unknown): void;
	onToolsChanged(this: void): void;
}

type RpcId = string | number;
type RequestScope = { signal: AbortSignal; timeout: number; diagnosticOwner?: string; verify?: () => void };
const rpcId = (value: unknown): value is RpcId => typeof value === 'number' || typeof value === 'string';

const networkFetch: typeof fetch = createNodeFetch(undefined, { timeouts: { firstByteMs: 0, streamIdleMs: 0 }, observer: observeOutbound });
const credentialName = /credential|token|secret|password|passphrase|cookie|authorization|api[-_]?key|access[-_]?key|private[-_]?key/i;

function localMcpEnvironment(inherited: readonly (readonly [string, string | undefined])[], configured?: Record<string, string>): Record<string, string> {
	const windows = process.platform === 'win32';
	const keys = windows ? ['SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP'] : [];
	const path = process.env.PATH;
	const executablePath = process.platform === 'darwin' ? [path || '/usr/bin:/bin', '/usr/local/bin', '/opt/homebrew/bin'].join(delimiter) : path;
	const defaultValues = [['PATH', executablePath] as const, ...keys.map((key) => [key, process.env[key]] as const)];
	const values = new Map<string, string>();
	const envName = (name: string) => windows ? name.toUpperCase() : name;
	for (const [name, value] of [...defaultValues, ...inherited]) {
		if (value !== undefined && !value.startsWith('()')) values.set(envName(name), value);
	}
	for (const [name, value] of Object.entries(configured ?? {})) values.set(envName(name), value);
	return Object.fromEntries(values);
}

function fragments(values: Array<string | undefined>): string[] {
	const unique = new Set<string>();
	for (const value of values) if (value) {
		unique.add(value);
		unique.add(JSON.stringify(value).slice(1, -1));
		const encoded = new URLSearchParams({ value }).toString().slice(6);
		unique.add(encoded);
		unique.add(encoded.replaceAll('+', '%20'));
	}
	return [...unique].sort((a, b) => b.length - a.length);
}

function hideSecrets(text: string, sensitive: string[]): string {
	return sensitive.reduce((safe, secret) => safe.split(secret).join('[redacted]'), text);
}

async function whileActive<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	let abort: () => void = () => {};
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () => {
			const reason: unknown = signal.reason;
			reject(reason instanceof Error ? reason : new Error('MCP operation cancelled.'));
		};
		signal.addEventListener('abort', abort, { once: true });
		if (signal.aborted) abort();
	});
	try { return await Promise.race([promise, cancelled]); }
	finally { signal.removeEventListener('abort', abort); }
}

async function paginate<T>(request: (params: { cursor?: string }) => Promise<{ entries: T[]; nextCursor?: string }>, signal: AbortSignal): Promise<T[]> {
	const results: T[] = [];
	const cursors = new Set<string>();
	let cursor: string | undefined;
	do {
		signal.throwIfAborted();
		const page = await request(cursor ? { cursor } : {});
		for (const item of page.entries) results.push(item);
		cursor = page.nextCursor;
		if (cursor && cursors.has(cursor)) throw new Error('Server returned a repeated pagination cursor.');
		if (cursor) cursors.add(cursor);
	} while (cursor);
	return results;
}

function optionalResourceList<T>(promise: Promise<T[]>): Promise<T[]> {
	return promise.catch((error: unknown) => {
		if (error instanceof McpError && error.code === Number(ErrorCode.MethodNotFound)) return [];
		throw error;
	});
}

function rpcBody(body: RequestInit['body']): { id?: unknown; method?: unknown } | undefined {
	if (typeof body !== 'string' || !body.startsWith('{')) return;
	const candidate = JSON.parse(body) as { jsonrpc?: string; id?: unknown; method?: unknown };
	return candidate.jsonrpc === '2.0' ? candidate : undefined;
}

async function readMcpServiceError(response: Response): Promise<string | undefined> {
	if (response.status !== 200 || !/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) return;
	const body: unknown = await response.clone().json().catch(() => undefined);
	if (!body || typeof body !== 'object' || 'jsonrpc' in body || !('success' in body) || body.success !== false) return;
	const code = 'code' in body && typeof body.code === 'number' ? ` (${body.code})` : '';
	const message = 'msg' in body && typeof body.msg === 'string' ? body.msg
		: 'message' in body && typeof body.message === 'string' ? body.message : '';
	return `MCP provider rejected the request${code}${message ? `, ${message}` : '.'}`;
}

/** 少数服务把整份 JSON 再编码成字符串。只移除确定的外层和字符串外空白，不经数字转换重写原值。 */
function displayToolText(text: string) {
	if (text.length > 1_000_000) return text;
	try {
		const value: unknown = text.trimStart().startsWith('"') ? JSON.parse(text) : text;
		if (typeof value !== 'string' || !/^\s*[[{]/u.test(value)) return text;
		JSON.parse(value);
		return value.replace(/"(?:[^"\\]|\\.)*"|\s+/gu, match => match.startsWith('"') ? match : '');
	} catch {
		return text;
	}
}

function resourceContent(resource: { uri: string; mimeType?: string } & ({ text: string } | { blob: string })): string {
	return `${resource.uri}\n${'text' in resource ? resource.text : `Binary content (${resource.mimeType ?? 'unknown format'})`}`;
}

function toolImages() {
	const images: NonNullable<ImageToolOutput['images']> = [];
	let remaining = MAX_REQUEST_IMAGE_BYTES * 4 / 3;
	return { images, add(data: string) {
		if (images.length >= MAX_IMAGES || data.length > remaining) return;
		try {
			const image = decodeToolImage(data);
			images.push(image);
			remaining -= image.data.length;
		} catch { /* Preserve the textual result when the media is invalid. */ }
	} };
}

function authFailure(error: unknown): boolean {
	return error instanceof McpAuthRequiredError || error instanceof UnauthorizedError
		|| (error instanceof StreamableHTTPError && error.code === 401);
}

export function createMcpConnection(options: ConnectionOptions): McpConnection {
	const { server, cwd, clientInfo, oauth, openBrowser, onClose, onToolsChanged } = options;
	const controller = new AbortController();
	const lifetime = AbortSignal.any([options.signal, controller.signal]);
	const requests = new AsyncScope<RequestScope>();
	let issuing: RequestScope | undefined;
	function dispatch<T>(scope: RequestScope, send: () => Promise<T>) {
		if (server.type === 'stdio') scope.verify?.();
		const previous = issuing;
		issuing = scope;
		try { return send(); }
		finally { issuing = previous; }
	}
	const oauthSettings = { clientId: server.oauthClientId, clientSecret: server.secrets?.oauthClientSecret,
		scopes: server.oauthScopes, callbackPort: server.oauthCallbackPort };
	const startupMs = Math.max(1, Math.round((server.startupTimeout ?? 10) * 1_000));
	const operationMs = Math.max(1, Math.round((server.toolTimeout ?? 60) * 1_000));
	let client: Client | undefined;
	let live: Client | undefined;
	let pendingClose: Promise<void> | undefined;

	const envValues = (server.envVars ?? []).map((name) => [name, process.env[name]] as const);
	const envHeaders = Object.entries(server.envHeaders ?? {}).map(([header, name]) => [header, process.env[name]] as const);
	const bearer = (server.secrets?.bearerToken || (server.bearerTokenEnv ? process.env[server.bearerTokenEnv] : undefined))
		?.trim().replace(/^Bearer[\t ]+/i, '');
	const headers = new Headers(server.secrets?.headers);
	for (const [key, value] of envHeaders) if (value !== undefined) headers.set(key, value);
	if (bearer) headers.set('Authorization', `Bearer ${bearer}`);
	const endpoint = server.secrets?.url ?? server.url;
	const authorization = headers.get('Authorization') ?? '';
	const credentialValues = [bearer, oauthSettings.clientSecret, server.secrets?.url,
		authorization.replace(/^\w+\s+/, ''), ...Object.values(server.secrets?.headers ?? {}),
		...mcpArgumentSecretValues(server.secrets?.args),
		...Object.entries(server.secrets?.env ?? {}).filter(([key]) => credentialName.test(key) || server.secretRefs?.env?.[key]).map(([, value]) => value),
		...envValues.filter(([key]) => credentialName.test(key)).map(([, value]) => value),
		...envHeaders.map(([, value]) => value)];
	if (endpoint) {
		const url = new URL(endpoint);
		url.searchParams.forEach((value, key) => {
			if (value && (server.secrets?.url || credentialName.test(key))) credentialValues.push(value);
		});
	}
	const usedOAuthSecrets = new Set(oauthSecretValues(oauth));
	const scopedOAuth: McpOAuthStorage = {
		read: () => oauth.read(),
		write: (value) => {
			oauth.write(value);
			for (const secret of oauthSecretValues(oauth)) usedOAuthSecrets.add(secret);
		},
	};
	const credentials = () => fragments([...credentialValues, ...usedOAuthSecrets]);
	const redact = (value: string): string => hideSecrets(value, credentials());
	const safeError = (error: unknown): Error => authFailure(error) ? new McpAuthRequiredError()
		: new Error(redact(error instanceof Error ? error.message : String(error)).slice(0, 2000));
	const scoped = async <T>(timeout: number, taskSignal: AbortSignal | undefined, run: (scope: RequestScope) => Promise<T>, diagnosticOwner?: string, verify?: () => void): Promise<T> => {
		const deadline = AbortSignal.timeout(timeout);
		const signal = AbortSignal.any(taskSignal ? [deadline, lifetime, taskSignal] : [deadline, lifetime]);
		signal.throwIfAborted();
		const scope: RequestScope = { timeout: timeout + 100, signal, diagnosticOwner, verify };
		try { return await whileActive(requests.run(scope, () => run(scope)), signal); }
		catch (error) {
			if (deadline.aborted && !taskSignal?.aborted && !lifetime.aborted) throw new Error('MCP server response timed out.');
			throw safeError(error);
		}
	};

	function remoteTransport(url: URL, provider?: OAuthClientProvider, onChallenge?: (challenge: McpOAuthChallenge) => void) {
		if (url.username || url.password || !isSecureServiceUrl(url)) throw new Error('Remote MCP requires HTTPS. HTTP is allowed on loopback.');
		const operations = new Map<RpcId, RequestScope>();
		const fetchMcp: typeof fetch = async (input, init) => {
			const request = new Request(input, init);
			const target = new URL(request.url);
			if (!isSecureServiceUrl(target)) throw new Error('Remote MCP requests require HTTPS.');
			const message = rpcBody(init?.body);
			const accept = request.headers.get('Accept') ?? '';
			const mcpRequest = target.origin === url.origin && (Boolean(message) || accept.includes('text/event-stream') || request.method === 'DELETE');
			if (mcpRequest) headers.forEach((value, key) => {
				if (!onChallenge || key !== 'authorization') request.headers.set(key, value);
			});
			if (!mcpRequest && provider && !oauthTargetAllowed(url, target)) throw new Error('OAuth endpoints require a secure connection.');
			const operation = mcpRequest && rpcId(message?.id) ? operations.get(message.id) : undefined;
			const requestScope = operation ?? (!mcpRequest || message?.id !== undefined ? requests.getStore() : undefined);
			const current = requestScope?.signal;
			const fetch = diagnosticFetch(networkFetch, requestScope?.diagnosticOwner ?? options.diagnosticOwner,
				requestScope?.verify ?? options.beforeDispatch);
			const response = await fetch(request, { signal: AbortSignal.any(current
				? [current, lifetime, request.signal] : [lifetime, request.signal]) });
			if (mcpRequest && onChallenge && response.status === 401) onChallenge(extractWWWAuthenticateParams(response));
			if (mcpRequest && (message?.method === 'initialize' || message?.method === 'tools/list')) {
				const problem = await readMcpServiceError(response);
				if (problem) {
					await response.body?.cancel();
					throw new Error(redact(problem).replace(/\s+/g, ' ').trim());
				}
			}
			return response;
		};
		// 旧版 Scribe 已保存的 SSE 配置仍需使用同一连接方式。
		const transport: import('@modelcontextprotocol/sdk/shared/transport.js').Transport = server.type === 'sse'
			? new LegacyMcpStream(url, fetchMcp, provider)
			: new StreamableHTTPClientTransport(url, { fetch: fetchMcp, authProvider: provider });
		const send = transport.send.bind(transport);
		transport.send = async (message, sendOptions) => {
			const operation = issuing;
			if (!operation || !('method' in message) || !('id' in message) || !rpcId(message.id)) return send(message, sendOptions);
			// Keep the signal and owner until the SDK finishes sending, even if the caller has already cancelled.
			operations.set(message.id, operation);
			try { await send(message, sendOptions); }
			finally { operations.delete(message.id); }
		};
		return transport;
	}

	function makeTransport(onChallenge?: (challenge: McpOAuthChallenge) => void) {
		if (server.type === 'stdio') {
			if (!server.command) throw new Error('Enter a local launch command.');
			return new StdioClientTransport({ command: server.command, args: restoreMcpArgumentSecrets(server.args, server.secrets?.args),
				cwd: server.cwd ? resolve(cwd, server.cwd) : cwd, env: localMcpEnvironment(envValues, server.secrets?.env), stderr: 'ignore' });
		}
		if (!endpoint) throw new Error('Enter a server address.');
		const url = new URL(endpoint);
		const provider = !onChallenge && !headers.has('Authorization') && oauthURLAllowed(url)
			? savedOAuthProvider(oauthSettings, scopedOAuth, lifetime) : undefined;
		return remoteTransport(url, provider, onChallenge);
	}

	async function catalog(candidate: Client, scope: RequestScope): Promise<McpToolInfo[]> {
		if (!candidate.getServerCapabilities()?.tools) return [];
		const listed = await paginate(async (params) => {
			const { tools, nextCursor } = await dispatch(scope, () => candidate.listTools(params, scope));
			return { entries: tools, nextCursor };
		}, scope.signal);
		const sensitive = credentials();
		const names = new Set<string>();
		return listed.flatMap(({ name, description, inputSchema, annotations }): McpToolInfo[] => {
			if (names.has(name)) throw new Error('MCP server returned duplicate tool names.');
			names.add(name);
			const schema = JSON.stringify(inputSchema);
			if (sensitive.some((value) => name.includes(value) || schema.includes(value))) return [];
			return [{ name, inputSchema, description: description && hideSecrets(description, sensitive),
				annotations: annotations && { ...annotations, title: annotations.title && hideSecrets(annotations.title, sensitive) } }];
		});
	}

	async function connect(onChallenge?: (challenge: McpOAuthChallenge) => void): Promise<Catalog> {
		lifetime.throwIfAborted();
		const candidate = new Client(clientInfo, { capabilities: {}, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() });
		let lastError: Error | undefined;
		client = candidate;
		candidate.onclose = () => {
			if (client !== candidate) return;
			client = undefined;
			if (live === candidate) {
				live = undefined;
				onClose(lastError ?? new Error('MCP connection lost.'));
			}
		};
		candidate.onerror = (error) => {
			lastError = safeError(error);
		};
		candidate.setNotificationHandler(ToolListChangedNotificationSchema, () => {
			if (live === candidate) onToolsChanged();
		});
		try {
			const transport = makeTransport(onChallenge);
			const tools = await scoped(startupMs, undefined, async (scope) => {
				await candidate.connect(transport, scope);
				return onChallenge ? [] : catalog(candidate, scope);
			});
			lifetime.throwIfAborted();
			if (client !== candidate) throw lastError ?? new Error('MCP connection lost.');
			if (!onChallenge) live = candidate;
			const version = candidate.getServerVersion()?.version;
			const instructions = candidate.getInstructions();
			return { tools, version: version && redact(version), resources: Boolean(candidate.getServerCapabilities()?.resources),
				instructions: instructions && redact(instructions).slice(0, 4_000), prompts: Boolean(candidate.getServerCapabilities()?.prompts) };
		} catch (error) {
			if (client === candidate) client = undefined;
			await candidate.close().catch(() => {});
			throw safeError(error);
		}
	}

	function ready(): Client {
		if (!live || lifetime.aborted) throw new Error('MCP server disconnected.');
		return live;
	}

	const disconnect = async () => {
		const current = client;
		client = live = undefined;
		await current?.close().catch(() => {});
	};
	const close = () => {
		if (pendingClose) return pendingClose;
		lifetime.removeEventListener('abort', stop);
		controller.abort();
		pendingClose = disconnect();
		return pendingClose;
	};
	const stop = () => { void close(); };
	lifetime.addEventListener('abort', stop, { once: true });

	return {
		reportsDispatch: true,
		start: () => connect(),
		async login() {
			if (server.type === 'stdio' || !endpoint) throw new Error('Browser sign-in unavailable on this server.');
			const serverUrl = new URL(endpoint);
			if (!oauthURLAllowed(serverUrl) || headers.has('Authorization')) throw new Error('Browser sign-in requires a secure address without an access token.');
			let challenge: McpOAuthChallenge | undefined;
			try { await connect((value) => { challenge = value; }); }
			catch (error) { if (!authFailure(error)) throw error; }
			finally { await disconnect(); }
			try { await loginMcpOAuth({ serverUrl, settings: oauthSettings, store: scopedOAuth, challenge, openBrowser, fetch: networkFetch, signal: lifetime }); }
			catch (error) {
				lifetime.throwIfAborted();
				throw new Error(error instanceof McpAuthRequiredError ? error.message : 'MCP sign-in incomplete. Check server authentication settings and retry.');
			}
			return connect();
		},
		listTools: (signal) => scoped(startupMs, signal, (scope) => catalog(ready(), scope)),
		listPrompts: (signal) => scoped(operationMs, signal, async (scope) => {
			const current = ready();
			const prompts = await paginate(async (params) => {
				const { prompts, nextCursor } = await current.listPrompts(params, scope);
				return { entries: prompts, nextCursor };
			}, scope.signal);
			const sensitive = credentials();
			return prompts.filter(({ name, arguments: args }) => !sensitive.some((secret) =>
				name.includes(secret) || args?.some((arg) => arg.name.includes(secret)))).map(({ name, title, description, arguments: args }) => ({
				name, title: title && redact(title), description: description && redact(description),
				arguments: args?.map((arg) => ({ ...arg, description: arg.description && redact(arg.description) })),
			}));
		}),
		getPrompt: (name, args, signal, diagnosticOwner) => scoped(operationMs, signal, async (scope) => {
			const { messages } = await dispatch(scope, () => ready().getPrompt({ name, arguments: args }, scope));
			const text = messages.map(({ content }) => {
				if (content.type !== 'text') throw new Error('This MCP template contains non-text content unsupported by this input.');
				return redact(content.text);
			}).join('\n\n');
			if (!text.trim() || Buffer.byteLength(text) > 128_000) throw new Error('MCP template contains no usable text or exceeds the length limit.');
			return text;
		}, diagnosticOwner),
		callTool: (name, args, signal, diagnosticOwner, verify) => scoped(operationMs, signal, async (scope) => {
			const { content, structuredContent, isError } = await dispatch(scope, () => ready().callTool({ name, arguments: args }, undefined, scope)) as CallToolResult;
			const media = toolImages();
			const text = content.map((item) => {
				switch (item.type) {
					case 'text': return displayToolText(redact(item.text));
					case 'resource':
						if ('blob' in item.resource && item.resource.mimeType?.startsWith('image/')) media.add(item.resource.blob);
						return resourceContent(item.resource);
					case 'resource_link': return JSON.stringify({ uri: item.uri, name: item.name, description: item.description, mimeType: item.mimeType });
					case 'image':
						media.add(item.data);
						return `Image (${item.mimeType})`;
					case 'audio': return `Audio (${item.mimeType})`;
				}
			});
			if (structuredContent) {
				const output = JSON.stringify(structuredContent);
				if (!text.includes(output)) text.push(output);
			}
			return { content: redact(text.join('\n\n')), isError: isError === true, ...(media.images.length && { images: media.images }) };
		}, diagnosticOwner, verify),
		listResources: (signal, diagnosticOwner, verify) => scoped(operationMs, signal, async (scope) => {
			const current = ready();
			const [resources, templates] = await Promise.all([
				optionalResourceList(paginate(async (params) => {
					const result = await dispatch(scope, () => current.listResources(params, scope));
					return { entries: result.resources.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })), nextCursor: result.nextCursor };
				}, scope.signal)),
				optionalResourceList(paginate(async (params) => {
					const result = await dispatch(scope, () => current.listResourceTemplates(params, scope));
					return { entries: result.resourceTemplates.map(({ uriTemplate, name, description, mimeType }) => ({ uriTemplate, name, description, mimeType })), nextCursor: result.nextCursor };
				}, scope.signal)),
			]);
			return { content: redact(JSON.stringify({ resources, templates })), isError: false };
		}, diagnosticOwner, verify),
		readResource: (uri, signal, diagnosticOwner, verify) => scoped(operationMs, signal, async (scope) => {
			const result = await dispatch(scope, () => ready().readResource({ uri }, scope));
			const media = toolImages();
			for (const item of result.contents) {
				if ('blob' in item && item.mimeType?.startsWith('image/')) media.add(item.blob);
			}
			return { content: redact(result.contents.map(resourceContent).join('\n\n')), isError: false,
				...(media.images.length && { images: media.images }) };
		}, diagnosticOwner, verify),
		redact,
		close,
	};
}
