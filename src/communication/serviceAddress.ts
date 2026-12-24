export function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/u, '');
	return host === 'localhost' || host === '[::1]' || host === '::1' || /^127(?:\.\d{1,3}){3}$/u.test(host);
}

/** 远端服务必须通过 TLS；HTTP 仅用于本机模型和服务。 */
export function isSecureServiceUrl(url: URL): boolean {
	if (url.username || url.password) return false;
	if (url.protocol === 'https:') return true;
	return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

/** 脱敏地址只保留 http(s) 的 origin 与 pathname，去掉用户信息、查询参数和片段；无法解析时返回 undefined。 */
export function publicServiceAddress(value: string): string | undefined {
	const url = URL.parse(value);
	if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname) return undefined;
	return url.origin + url.pathname;
}

/** 独立调用轨迹使用的地址：无法解析时写入安全占位，绝不回写原文。 */
export function traceServiceAddress(value: string): string {
	return publicServiceAddress(value) ?? 'redacted';
}
