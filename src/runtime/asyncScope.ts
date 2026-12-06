import { createHook, executionAsyncResource } from 'node:async_hooks';

interface Scope<T> {
	value: T;
	active: boolean;
}

// Node 24's AsyncLocalStorage reads a V8 context slot also used by Blink.
// Track Node async resources directly so DOM events can safely read the scope.
export class AsyncScope<T> {
	private readonly stores = new WeakMap<object, Scope<T>>();
	private running = 0;
	private readonly propagation = createHook({
		init: (_id, _type, _parentId, resource) => {
			const store = this.stores.get(executionAsyncResource());
			if (store?.active) this.stores.set(resource, store);
		},
	});

	getStore(): T | undefined {
		const store = this.stores.get(executionAsyncResource());
		return store?.active ? store.value : undefined;
	}

	async run<R>(value: T, work: () => Promise<R>): Promise<R> {
		const resource = executionAsyncResource();
		const previous = this.stores.get(resource);
		const store: Scope<T> = { value, active: true };
		if (this.running++ === 0) this.propagation.enable();
		try {
			let result: Promise<R>;
			this.stores.set(resource, store);
			try {
				result = work();
			} finally {
				if (previous) this.stores.set(resource, previous);
				else this.stores.delete(resource);
			}
			return await result;
		} finally {
			store.active = false;
			if (--this.running === 0) this.propagation.disable();
		}
	}
}
