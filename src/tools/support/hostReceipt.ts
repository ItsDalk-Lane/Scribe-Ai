import type { CommandDelivery, FileDelivery, ToolDelivery } from '../../types';

// 只有本机结果转换器产生凭据。符号不会随 JSON、历史数据或普通对象展开进入其他调用。
const receipt = Symbol('tool host receipt');

export function hostReceipt<T extends FileDelivery | CommandDelivery>(value: T): Promise<T> {
	return Promise.resolve(Object.defineProperty({ ...value }, receipt, { value: true }));
}

export function isHostReceipt(value: ToolDelivery): value is FileDelivery | CommandDelivery {
	return typeof value !== 'string' && Object.prototype.hasOwnProperty.call(value, receipt);
}
