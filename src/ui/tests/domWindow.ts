import { after } from 'node:test';
import { Window } from 'happy-dom';

// React checks for native input events when its renderer is first imported.
export const testWindow = new Window();
const globals = globalThis;
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: testWindow, document: testWindow.document })) {
	originals.set(key, Object.getOwnPropertyDescriptor(globals, key));
	Object.defineProperty(globals, key, { configurable: true, writable: true, value });
}
after(async () => {
	try { await testWindow.happyDOM.close(); }
	finally {
		for (const [key, original] of originals) {
			if (original) Object.defineProperty(globals, key, original);
			else Reflect.deleteProperty(globals, key);
		}
	}
});
