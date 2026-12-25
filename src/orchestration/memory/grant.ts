import { selectedMemoryPipeline } from '../memoryV2/runtime';
import type { QueuedModelDestination, ScribeSettings, TaskMemoryGrant, TaskRequest } from '../../types';

/** 绑定聊天接收方身份：模型、确认后的目的地与读取快照接收方；不包含可变推理档位。 */
export function memoryRecipientBinding(input: {
	providerId?: string;
	model?: string;
	destination?: Pick<QueuedModelDestination, 'providerId' | 'model' | 'baseUrl' | 'api' | 'fingerprint'>;
}): string {
	return JSON.stringify([
		input.providerId ?? input.destination?.providerId ?? '',
		input.model ?? input.destination?.model ?? '',
		input.destination?.baseUrl ?? '',
		input.destination?.api ?? '',
		input.destination?.fingerprint ?? '',
	]);
}

/** 在提交、入队或插话时冻结长期记忆授权与聊天接收方；之后只与实时开关和接收方取交集。 */
export function freezeMemoryGrant(
	settings: Pick<ScribeSettings, 'memory' | 'memoryV2' | 'providerId' | 'model'>,
	request: TaskRequest,
	options: { providerId?: string; model?: string; destination?: QueuedModelDestination } = {},
): TaskMemoryGrant {
	return {
		allowed: selectedMemoryPipeline(settings) === 'legacy' && settings.memory?.enabled === true && !request.memoryV2Grant && !request.memoryV2Disabled,
		recipient: memoryRecipientBinding({
			providerId: options.providerId ?? options.destination?.providerId ?? settings.providerId,
			model: options.model ?? options.destination?.model ?? settings.model,
			destination: options.destination,
		}),
	};
}

const memoryGrantDenied = Symbol('scribe.memoryGrantDenied');

/** 只在当前内存对象上标记本次提交/入队发生在开关关闭时，避免异步启动前被新开关追授；不写入快照。 */
export function markMemoryGrantDenied(request: TaskRequest): void {
	if (Object.prototype.hasOwnProperty.call(request, memoryGrantDenied)) return;
	Object.defineProperty(request, memoryGrantDenied, { value: true, enumerable: false, configurable: true });
}

export function memoryGrantWasDenied(request: TaskRequest | undefined): boolean {
	return Boolean(request && (request as unknown as Record<symbol, unknown>)[memoryGrantDenied]);
}
