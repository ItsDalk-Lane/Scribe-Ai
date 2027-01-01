declare const __SCRIBE_BUILD_ID__: string | undefined;

/** 构建时注入的内容摘要，覆盖源码、内嵌资源、样式、清单、锁定依赖与构建配置，排除时间和本机绝对路径。 */
export const PLUGIN_BUILD_DIGEST = typeof __SCRIBE_BUILD_ID__ === 'string' && /^[a-f0-9]{8,64}$/u.test(__SCRIBE_BUILD_ID__)
	? __SCRIBE_BUILD_ID__ : '';

/** 在清单版本号后补充构建内容标识；不修改清单版本，也不进入模型请求。 */
export function pluginBuildId(manifest: { id: string; version: string }): string {
	return PLUGIN_BUILD_DIGEST ? `${manifest.id}@${manifest.version}+${PLUGIN_BUILD_DIGEST}` : `${manifest.id}@${manifest.version}`;
}
