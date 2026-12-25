import { SEARCH_TOOL_DESCRIPTION, WRITE_TOOL_DESCRIPTION } from '../../orchestration/memoryV2/toolContract';
import { catalogEntry } from '../toolCatalog';
import assert from 'node:assert/strict';
import { modelToolSpec, withToolIntent } from '../support/toolInput';
import { toolMetadata } from '../toolMetadata';
import type { ToolDefinition, ToolSpec } from '../../types';

// 只检查使用固定英文标识的内置工具样本，覆盖嵌套参数、示例和动态说明。
// 外部服务器自行提供的说明、用户命名的模型和实际调用参数不受此约束。
export function assertEnglishTool({ name, description, inputSchema }: ToolSpec) {
	// 记忆工具正文由提示词契约逐字规定。参数和其他内置工具继续按统一语言检查。
	const fixed = name === 'SearchMemory' ? SEARCH_TOOL_DESCRIPTION : name === 'WriteMemory' ? WRITE_TOOL_DESCRIPTION : undefined;
	if (fixed) assert.equal(description, fixed);
	else assert.match(description, /[a-z]/iu, name);
	// 服务商约定的枚举和默认值可能是中文标识，例如音色名称，必须原样传递。
	const spec = JSON.stringify({ name, description: fixed ? undefined : description, inputSchema }, (key, value: unknown) =>
		key === 'enum' || key === 'const' || key === 'default' ? undefined : value);
	assert.doesNotMatch(spec, /[\p{Script=Han}。，、；：（）]/u, name);
}

const runtimeFields = new Set<keyof ToolDefinition>([
	'name', 'description', 'inputSchema', 'isReadOnly', 'destructive', 'concurrentSafe', 'effects', 'maxResultSizeChars',
	'classify', 'prepare', 'prepareConcurrent', 'isAvailable', 'isVisible',
]);

export function assertBuiltinTool(tool: ToolDefinition) {
	assertEnglishTool(tool);
	const { name } = tool;
	for (const key of Object.getOwnPropertyNames(tool)) {
		assert.ok(runtimeFields.has(key as keyof ToolDefinition), name + '.' + key);
	}
	assert.ok(catalogEntry(name), name);
	assert.equal(typeof tool.prepare, 'function', name);
	assert.equal(typeof tool.isReadOnly, 'boolean', name);
	assert.equal(tool.inputSchema.type, 'object', name);
	assert.ok(Array.isArray(tool.effects) && !tool.effects.includes('unknown'), name);
	const meta = toolMetadata(tool);
	assert.ok(Number.isSafeInteger(meta.maxResultSizeChars) && meta.maxResultSizeChars > 0, name);
	assert.ok(!tool.destructive || !tool.isReadOnly, name);
	assert.ok(!tool.concurrentSafe || meta.localRead, name);
	assert.ok(!tool.prepareConcurrent || meta.parallel, name);
	assert.equal(new Set(meta.effects).size, meta.effects.length, name);
	for (const spec of [modelToolSpec(tool), withToolIntent(tool)]) {
		assert.deepEqual(Object.keys(spec), ['name', 'description', 'inputSchema'], name);
		assertEnglishTool(spec);
	}
}
