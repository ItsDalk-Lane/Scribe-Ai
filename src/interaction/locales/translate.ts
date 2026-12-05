import { formatUiText, selectUiText } from '../uiLanguage';
import { messages } from './messages';

type PlaceholderNames<Text extends string> = Text extends `${string}{${infer Name}}${infer Rest}`
	? (Name extends '' ? never : Name) | PlaceholderNames<Rest> : never;

type MessageKey = keyof typeof messages;

export function tr<Key extends MessageKey>(key: Key, ...args: [PlaceholderNames<typeof messages[Key][0]>] extends [never]
	? [] : [values: Record<PlaceholderNames<typeof messages[Key][0]>, string | number>]): string {
	const text = selectUiText(messages[key]);
	return args[0] ? formatUiText(text, args[0]) : text;
}
