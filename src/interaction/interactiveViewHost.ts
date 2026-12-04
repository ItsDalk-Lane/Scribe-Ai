import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DiscoveredSkill } from '../skills/discovery';
import type { SkillRegistry } from '../types';
import { readConversationViewFile, ViewFileError, type ViewReadErrorCode } from '../orchestration/storage/interactiveViews';
import {
	buildInteractiveViewDocument,
	parseVendorManifest,
	VIEW_HEADER_CSP,
	type VendorResource,
	type ViewTheme,
} from './interactiveViewDocument';

export const VISUALIZE_SKILL_NAME = 'visualize';

export type ViewHostErrorCode = ViewReadErrorCode | 'missing-skill' | 'skill-assets' | 'server-failed';

export class ViewHostError extends Error {
	readonly code: ViewHostErrorCode;
	constructor(code: ViewHostErrorCode, message: string) {
		super(message);
		this.name = 'ViewHostError';
		this.code = code;
	}
}

export interface PreparedInteractiveView {
	url: string;
	origin: string;
	relativePath: string;
	release(): void;
}

interface SkillKit {
	skill: DiscoveredSkill;
	css: string;
	kitHtml: string;
	vendor: VendorResource[];
	vendorFiles: ReadonlySet<string>;
	vendorCache: Map<string, string>;
	calendarJs?: string;
}

interface MountedView {
	html: string;
	kit: SkillKit;
}

const ROUTE_PREFIX = '/__scribe__/v/';
const TOKEN_PATTERN = /^[a-f0-9]{48}$/u;
const VENDOR_FILE_PATTERN = /^[a-z0-9][a-z0-9.-]*\.js$/u;

export interface InteractiveViewHost {
	prepare(input: { conversationId: string; referencePath: string; theme: ViewTheme }): Promise<PreparedInteractiveView>;
	dispose(): void;
}

/**
 * 本机回环临时服务：仅监听 127.0.0.1 随机端口，按每次挂载生成的随机口令提供组装后的页面和 visualize 技能自带库。
 * 随插件卸载关闭。
 */
export function createInteractiveViewHost(vaultRoot: string, skills: Pick<SkillRegistry, 'list' | 'read' | 'subscribe'>): InteractiveViewHost {
	const mounted = new Map<string, MountedView>();
	let server: Server | undefined;
	let starting: Promise<number> | undefined;
	let cachedKit: Promise<SkillKit> | undefined;
	let disposed = false;

	const unsubscribe = skills.subscribe?.(() => { cachedKit = undefined; });

	async function loadSkillKit(): Promise<SkillKit> {
		if (!cachedKit) {
			cachedKit = (async () => {
				const list = await skills.list([], '');
				const skill = list.find((item) => item.name === VISUALIZE_SKILL_NAME && item.enabled)
					?? list.find((item) => item.name === VISUALIZE_SKILL_NAME);
				if (!skill) {
					throw new ViewHostError('missing-skill', '未安装 visualize 技能，无法渲染交互视图。');
				}
				try {
					const [css, kitHtml, manifestRaw] = await Promise.all([
						skills.read(skill, 'assets/visualize.css'),
						skills.read(skill, 'assets/visualize.html'),
						skills.read(skill, 'assets/vendor/manifest.json'),
					]);
					const vendor = parseVendorManifest(manifestRaw);
					const calendarJs = await skills.read(skill, 'assets/calendar.js').catch(() => undefined);
					return {
						skill,
						css,
						kitHtml,
						vendor,
						vendorFiles: new Set(vendor.map(({ file }) => file)),
						vendorCache: new Map(),
						...(calendarJs !== undefined && { calendarJs }),
					};
				} catch (error) {
					if (error instanceof ViewHostError) throw error;
					throw new ViewHostError('skill-assets', 'visualize 技能缺少所需的样式或运行文件。');
				}
			})().catch((error) => {
				cachedKit = undefined;
				throw error;
			});
		}
		return cachedKit;
	}

	async function readVendorFile(kit: SkillKit, file: string): Promise<string | undefined> {
		if (!VENDOR_FILE_PATTERN.test(file) || !kit.vendorFiles.has(file)) return;
		const existing = kit.vendorCache.get(file);
		if (existing !== undefined) return existing;
		const text = await skills.read(kit.skill, `assets/vendor/${file}`);
		kit.vendorCache.set(file, text);
		return text;
	}

	async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const method = request.method ?? 'GET';
		if (method !== 'GET' && method !== 'HEAD') {
			response.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
			response.end('Method Not Allowed');
			return;
		}
		const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
		if (!pathname.startsWith(ROUTE_PREFIX)) {
			response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('Not Found');
			return;
		}
		const segments = pathname.slice(ROUTE_PREFIX.length).split('/');
		const token = segments[0] ?? '';
		const view = TOKEN_PATTERN.test(token) ? mounted.get(token) : undefined;
		if (!view) {
			response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('Not Found');
			return;
		}
		if (segments.length === 1) {
			response.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				'Content-Security-Policy': VIEW_HEADER_CSP,
				'Cache-Control': 'no-store',
				'Referrer-Policy': 'no-referrer',
				'X-Content-Type-Options': 'nosniff',
			});
			response.end(method === 'HEAD' ? undefined : view.html);
			return;
		}
		if (segments.length === 3 && segments[1] === 'vendor') {
			const file = segments[2] ?? '';
			const content = await readVendorFile(view.kit, file).catch(() => undefined);
			if (content === undefined) {
				response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
				response.end('Not Found');
				return;
			}
			response.writeHead(200, {
				'Content-Type': 'application/javascript; charset=utf-8',
				'Cache-Control': 'private, max-age=3600',
				'X-Content-Type-Options': 'nosniff',
			});
			response.end(method === 'HEAD' ? undefined : content);
			return;
		}
		if (segments.length === 3 && segments[1] === 'assets' && segments[2] === 'calendar.js' && view.kit.calendarJs !== undefined) {
			response.writeHead(200, {
				'Content-Type': 'application/javascript; charset=utf-8',
				'Cache-Control': 'private, max-age=3600',
				'X-Content-Type-Options': 'nosniff',
			});
			response.end(method === 'HEAD' ? undefined : view.kit.calendarJs);
			return;
		}
		response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
		response.end('Not Found');
	}

	function ensureServer(): Promise<number> {
		if (disposed) return Promise.reject(new ViewHostError('server-failed', '交互视图服务已关闭。'));
		if (!starting) {
			starting = new Promise<number>((resolvePort, rejectPort) => {
				const created = createServer((request, response) => {
					void handleRequest(request, response).catch(() => {
						if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
						response.end('Internal Error');
					});
				});
				server = created;
				created.once('error', (error) => {
					starting = undefined;
					server = undefined;
					rejectPort(new ViewHostError('server-failed', error instanceof Error ? error.message : '无法启动交互视图服务。'));
				});
				created.listen(0, '127.0.0.1', () => {
					created.unref();
					const address = created.address() as AddressInfo | null;
					if (!address || typeof address === 'string') {
						created.close();
						starting = undefined;
						server = undefined;
						rejectPort(new ViewHostError('server-failed', '无法获取交互视图服务端口。'));
						return;
					}
					resolvePort(address.port);
				});
			});
		}
		return starting;
	}

	return {
		async prepare({ conversationId, referencePath, theme }) {
			let document;
			try {
				document = await readConversationViewFile(vaultRoot, conversationId, referencePath);
			} catch (error) {
				if (error instanceof ViewFileError) throw new ViewHostError(error.code, error.message);
				throw new ViewHostError('unreadable', '无法读取交互视图文件。');
			}
			const kit = await loadSkillKit();
			const port = await ensureServer();
			const token = randomBytes(24).toString('hex');
			const basePath = `${ROUTE_PREFIX}${token}`;
			const html = buildInteractiveViewDocument({
				fragment: document.html,
				theme,
				css: kit.css,
				kitHtml: kit.kitHtml,
				vendor: kit.vendor,
				vendorBasePath: `${basePath}/vendor`,
				...(kit.calendarJs !== undefined && { calendarScriptPath: `${basePath}/assets/calendar.js` }),
			});
			mounted.set(token, { html, kit });
			const origin = `http://127.0.0.1:${port}`;
			return {
				url: `${origin}${basePath}`,
				origin,
				relativePath: document.relativePath,
				release() {
					mounted.delete(token);
				},
			};
		},
		dispose() {
			disposed = true;
			unsubscribe?.();
			mounted.clear();
			cachedKit = undefined;
			starting = undefined;
			const current = server;
			server = undefined;
			current?.close();
			current?.closeAllConnections?.();
		},
	};
}
