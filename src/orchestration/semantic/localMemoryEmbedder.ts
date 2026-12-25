import { builtinRef, type EmbeddingService } from './backend';

/** 可选的本地向量能力；只允许本机模型，绝不借用聊天原话的外发授权。 */
export interface MemoryEmbedder {
	readonly identity: () => string;
	embed(texts: string[], query: boolean, signal: AbortSignal): Promise<Float32Array[]>;
}

export function createLocalMemoryEmbedder(embeddings: Pick<EmbeddingService, 'target' | 'embed'>): MemoryEmbedder {
	const localTarget = () => {
		const target = embeddings.target(builtinRef);
		return target && target.local && !target.restricted ? target : undefined;
	};
	return {
		identity: () => localTarget()?.identity ?? '',
		embed: async (texts, query, signal) => {
			const before = localTarget();
			if (!before) throw new Error('本地嵌入模型不可用。');
			return embeddings.embed(builtinRef, texts, {
				query,
				signal,
				authorize: target => {
					if (!target.local || target.restricted || target.identity !== before.identity) {
						throw new Error('本地嵌入接收方已变化。');
					}
				},
			});
		},
	};
}
