/** 检索与撤权都按会话限流，防止一次打开大量文件。每批独立计数，结果顺序与输入相同。 */
export const SOURCE_CONCURRENCY = 8;

export async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const count = Math.min(Math.max(1, limit), items.length);
	const runners = Array.from({ length: count }, async () => {
		for (;;) {
			const index = next;
			next += 1;
			if (index >= items.length) return;
			results[index] = await worker(items[index]!, index);
		}
	});
	await Promise.all(runners);
	return results;
}
