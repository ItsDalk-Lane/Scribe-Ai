import type { Message } from '../../types';

/** 仅对需要重新核验的回执启动异步工作。结果按原位置放回，不能改写历史，不能按完成顺序重排。 */
export async function projectReceipts(messages: Message[], replay: (message: Message) => Message | Promise<Message> | undefined): Promise<Message[]> {
	const result = messages.slice();
	const pending: Promise<Message>[] = [];
	const positions: number[] = [];
	for (let index = 0; index < result.length; index++) {
		let reading;
		try { reading = replay(result[index]!); }
		catch (error) {
			// 与逐条异步派发一致，同步报错当场转为拒绝，继续分派后续读取，并保留原有的失败顺序。
			reading = new Promise<never>(() => { throw error; });
		}
		if (!reading) continue;
		if ('role' in reading) result[index] = reading;
		else {
			pending.push(reading);
			positions.push(index);
		}
	}
	if (pending.length) {
		const restored = await Promise.all(pending);
		for (let i = 0; i < restored.length; i++) result[positions[i]!] = restored[i]!;
	}
	return result;
}
