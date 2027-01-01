import { join } from 'node:path';
import { createContextBuilder } from '../../../src/orchestration/context/contextBuilder';
import { normalizeSettings } from '../../../src/orchestration/settings/defaults';
import { createSessionController } from '../../../src/orchestration/sessionController';
import { createConversationStore } from '../../../src/orchestration/storage/conversationStore';
import { createToolRegistry } from '../../../src/tools';
import { createToolExecutor } from '../../../src/tools/executor';
import { createAgentLoop } from '../../../src/runtime/agentLoop';
import { bindAgent } from '../../../src/runtime/createAgent';
import { createModelCoordinator } from '../../../src/runtime/modelCoordinator';
import { createRunState } from '../../../src/runtime/runState';
import { createToolCoordinator } from '../../../src/runtime/toolCoordinator';

// 会话历史与附件分离。历史和内置技能不能成为用户要求列出的测试笔记。
export function startSession(app, root, annotations, { modules, service, prepare }) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-model-service';
	settings.model = 'test-model';
	const registry = createToolRegistry(modules(() => registry.all()));
	const models = createModelCoordinator(service, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const bind = bindAgent(createAgentLoop(models, tools));
	const runtime = { newState: createRunState, tools, models, createAgent(ctx, state) {
		prepare(ctx);
		return bind(ctx, state);
	} };
	const store = createConversationStore(join(root, 'history'));
	return createSessionController(app, settings, runtime, store, undefined, undefined, undefined, undefined,
		undefined, undefined, undefined, annotations || undefined);
}
