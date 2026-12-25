/** 文件名与目录只用于识别敏感资料，不决定哪些文本格式可用。 */
export function sensitiveFilePath(path: string): boolean {
	return /(?:^|[/\\])(?:\.git|\.ssh|\.aws|\.gnupg|\.obsidian|\.scribe-ai|\.env(?:\.[^/\\]*)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.git-credentials|(?:credentials|secrets?)(?:\.[^/\\]*)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/\\]+\.(?:pem|key|p12|pfx|ppk|jks|keystore))(?:[/\\]|$)/iu.test(path);
}
