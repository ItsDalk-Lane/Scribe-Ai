import { useMemo } from 'react';
import { Button } from '../../ui/Button';
import { uiText } from '../uiText';
import JumpNavigator from './JumpNavigator';

interface Entry {
	id: string;
	prompt: string;
	reply: string;
}

function describe(entry: Entry, index: number, label: string) {
	const turn = label.replace('{n}', (index + 1).toLocaleString());
	return { ...entry, turn, hasPreview: Boolean(entry.prompt || entry.reply), label: entry.prompt ? turn + ' · ' + entry.prompt : turn };
}

function listLabel({ prompt, reply, turn }: ReturnType<typeof describe>) {
	return <><span>{prompt || turn}</span>{reply && <span>{reply}</span>}</>;
}

export default function TurnNavigator({
	entries, liveEntry, current, onJump,
}: { entries: Entry[]; liveEntry?: Entry; current?: string; onJump: (id: string) => void }) {
	const text = uiText();
	const label = text.chatJumpToTurn;
	const turns = useMemo(() => entries.map((entry, index) => describe(entry, index, label)), [entries, label]);
	return <JumpNavigator entries={turns} liveEntry={liveEntry && describe(liveEntry, entries.length, label)}
		current={current} label={text.chatTurnNavigator} onJump={onJump} renderListLabel={listLabel}
		renderPreview={({ prompt, reply, turn }, choose) => <Button variant="ghost"
			className="scribe-turn-preview-action" tabIndex={-1} aria-label={turn} onClick={choose}>
			{prompt && <span>{prompt}</span>}
			{reply && <span className="scribe-turn-preview-reply">{reply}</span>}
		</Button>} />;
}
