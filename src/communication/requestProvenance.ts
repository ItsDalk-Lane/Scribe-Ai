import { createHash } from 'node:crypto';
import type { ModelRequest } from '../types';
import type { PromptSection, PromptSource } from '../orchestration/context/promptXml';

export function provenanceSection(tag: PromptSection['tag'], text: string, path: string, kind: PromptSource['kind'] = 'runtime'): PromptSection {
	const fingerprint = createHash('sha256').update(text).digest('hex');
	return { tag, text, source: { kind, path, fingerprint, version: fingerprint } };
}

export function requestProvenance(request: ModelRequest, purpose = 'chat'): PromptSection[] {
	const runtimeSource = (path: string, text: string): PromptSource => {
		const fingerprint = createHash('sha256').update(text).digest('hex');
		return { kind: 'runtime', path, fingerprint, version: fingerprint };
	};
	const versioned = (source: PromptSource): PromptSource => ({ ...source, version: source.version ?? source.fingerprint });
	const sections = request.messages.flatMap(({ content, promptSections, auditPromptSections }, index) => {
		const entries = [...promptSections ?? [], ...auditPromptSections ?? []];
		if (!entries.length && purpose !== 'chat' && content) entries.push({
			tag: 'reference-material', text: content, source: runtimeSource(`${purpose}:message:${index}`, content),
		});
		return entries.map((section): PromptSection => {
			const source = section.source ?? (section.sources?.length ? undefined : runtimeSource(`${purpose}:${section.tag}:${index}`, section.text));
			return { ...section, messageIndex: index, ...(source && { source: versioned(source) }),
				...(section.sources && { sources: section.sources.map(versioned) }) };
		});
	});
	if (request.system) sections.unshift({ tag: 'system-reminder', text: request.system,
		source: runtimeSource(`${purpose}:system-prompt`, request.system) });
	return sections;
}
