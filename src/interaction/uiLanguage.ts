import { getLanguage } from 'obsidian';

export type UiLanguage = 'en' | 'zh-CN' | 'zh-TW';
export type Localized<T> = readonly [en: T, zhCN: T, zhTW: T];

export function uiLanguage(): UiLanguage {
	const language = getLanguage().toLowerCase().replaceAll('_', '-');
	if (!/^zh(?:-|$)/u.test(language)) return 'en';
	if (/^zh-hans(?:-|$)/u.test(language)) return 'zh-CN';
	return /^zh-(?:hant|tw|hk|mo)(?:-|$)/u.test(language) ? 'zh-TW' : 'zh-CN';
}

const languageIndex = { en: 0, 'zh-CN': 1, 'zh-TW': 2 } as const;

export function selectUiText<T>(translations: Localized<T>): T {
	return translations[languageIndex[uiLanguage()]];
}

export function localizeUi(...translations: Localized<string>): string {
	return selectUiText(translations);
}

// Preserve the previous language of exported notes.
export function existingContentText(chinese: string, english: string): string {
	return uiLanguage() === 'en' ? english : chinese;
}

export { formatUiText } from './locales/format';
