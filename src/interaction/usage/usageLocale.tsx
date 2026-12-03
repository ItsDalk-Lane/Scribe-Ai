import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { usageFormatters, type UsageFormatters } from './usageFormat';
import { usageSettingsText, type UsageText } from './usageSettingsText';

const Locale = createContext<{ text: UsageText; f: UsageFormatters } | null>(null);

export function UsageLocaleProvider({ children }: { children: ReactNode }) {
	const text = useMemo(usageSettingsText, []);
	const value = useMemo(() => ({ text, f: usageFormatters(text) }), [text]);
	return <Locale.Provider value={value}>{children}</Locale.Provider>;
}

export function useUsageLocale() {
	const locale = useContext(Locale);
	if (!locale) throw new Error('用量页缺少语言环境');
	return locale;
}
