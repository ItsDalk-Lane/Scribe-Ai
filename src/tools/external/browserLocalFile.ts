import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { basename, dirname, extname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ToolContext } from '../../types';
import { authorizedLineRange, isWithinPath, openToolFile, recheckToolPath, resolveToolPath } from '../support/pathUtils';

const contentTypes: Record<string, string> = {
	'.json': 'application/json', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
	'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp',
	'.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};
export async function prepareLocalHtml(raw: string, ctx: ToolContext) {
	const url = /^file:/iu.test(raw) ? new URL(raw) : undefined;
	if (url?.host || /^[\\/]{2}/u.test(raw)) throw new Error('Supply a local HTML path.');
	const path = url ? fileURLToPath(url) : raw;
	if (!/\.html?$/iu.test(path)) throw new Error('Supply an HTTP(S) URL or local HTML path.');
	const target = await resolveToolPath(ctx, path, 'read', { requestApproval: true });
	if (!target.stat?.isFile() || authorizedLineRange(ctx, target)) throw new Error('Opening local HTML requires whole-file access.');
	const directory = dirname(target.absolutePath);
	const fileUrl = pathToFileURL(target.absolutePath);
	if (url) { fileUrl.search = url.search; fileUrl.hash = url.hash; }
	return {
		fileUrl,
		async mount() {
			await recheckToolPath(ctx, target, 'read');
			const token = '/' + randomUUID() + '/';
			let origin: string;
			const controller = new AbortController();
			const readContext = { ...ctx, signal: controller.signal };
			async function serve(route: string, response: ServerResponse, head: boolean) {
				const name = decodeURIComponent(new URL(route, origin).pathname.slice(token.length));
				if (!name || name.split(/[\\/\\\\]/u).some(part => !part || part.startsWith('.') || part.includes(':'))) throw new Error('Invalid path');
				const requested = resolve(directory, name);
				const type = contentTypes[extname(requested).toLowerCase()];
				if (!type || !isWithinPath(directory, requested)) throw new Error('Unsupported resource');
				const file = requested === target.absolutePath ? await recheckToolPath(readContext, target, 'read')
					: await resolveToolPath(readContext, requested, 'read');
				if (!isWithinPath(directory, file.absolutePath) || authorizedLineRange(readContext, file)
					|| !file.stat?.isFile() || file.stat.nlink !== 1) throw new Error('Resource unavailable');
				const { file: handle } = await openToolFile(file);
				try {
					response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
						'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
					if (head) response.end();
					else await pipeline(handle.createReadStream(), response, { signal: controller.signal });
				} finally { await handle.close(); }
			}
			const server = createServer((req, res) => {
				const route = req.url ?? '';
				if (req.headers.host !== new URL(origin).host || !route.startsWith(token) || !['GET', 'HEAD'].includes(req.method ?? '')) {
					res.writeHead(404).end(); return;
				}
				void serve(route, res, req.method === 'HEAD').catch(() => { if (!res.headersSent) res.writeHead(404); res.end(); });
			});
			await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
			const listening = server.address();
			if (!listening || typeof listening === 'string') { server.close(); throw new Error('Local HTML preview failed to start.'); }
			origin = 'http://127.0.0.1:' + listening.port;
			const address = new URL(token + encodeURIComponent(basename(target.absolutePath)), origin);
			address.search = fileUrl.search; address.hash = fileUrl.hash;
			return { address, source(rawAddress: string) {
				const current = new URL(rawAddress);
				if (current.origin !== origin || !current.pathname.startsWith(token)) return rawAddress;
				const local = pathToFileURL(resolve(directory, decodeURIComponent(current.pathname.slice(token.length))));
				local.search = current.search; local.hash = current.hash;
				return local.href;
			}, close() { controller.abort(); server.close(); server.closeAllConnections(); } };
		},
	};
}
