import { lstat, realpath } from 'node:fs/promises';
import { dirname, extname, join, posix, relative, win32 } from 'node:path';
import { useMemo } from 'react';
import { Notice, type App, type FileSystemAdapter } from 'obsidian';
import { isFileBackupPath } from '../../orchestration/storage/paths';
import type { RunState, SavedRun, SubagentView } from '../../types';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { ListItem } from '../../ui/ListItem';
import { setTooltip } from '../../ui/host/tooltip';
import { conversationFileBackups } from '../chatTurnContent';
import { openSystemDirectory } from '../openSystemDirectory';
import { uiText } from '../uiText';
import MetricPopover from './MetricPopover';

function fileIcon(name: string): string {
	const extension = extname(name).toLowerCase();
	if (extension === '.md' || extension === '.txt') return 'file-text';
	if (extension === '.tsx' || extension === '.jsx') return 'atom';
	if (extension === '.json') return 'file-json';
	if (/^\.(?:[cm]?[jt]s|css|html|py|sh|ya?ml)$/u.test(extension)) return 'file-code';
	return 'file';
}

export default function FileBackupsCapsule({ app, history, current, agents }: {
	app: App; history: readonly Pick<SavedRun, 'state'>[]; current?: RunState | null; agents?: readonly SubagentView[];
}) {
	const text = uiText();
	const backups = useMemo(() => conversationFileBackups(history, current, agents), [history, current, agents]);
	if (!backups.size) return null;

	async function openFolder(backup: string) {
		try {
			if (!isFileBackupPath(backup)) throw new Error();
			const root = await realpath((app.vault.adapter as FileSystemAdapter).getBasePath());
			const folder = dirname(join(root, backup));
			if (!(await lstat(folder)).isDirectory() || relative(folder, await realpath(folder)) !== '') throw new Error();
			await openSystemDirectory(folder);
		} catch {
			new Notice(text.chatBackupFolderUnavailable);
		}
	}

	const count = backups.size.toLocaleString();
	return <MetricPopover icon="archive" label={`${text.chatFileBackups} · ${count}`} heading={text.chatFileBackups} showHeading={false} hover>
		<ul className="scribe-backup-list">
			{Array.from(backups, ([backup, source]) => {
				const name = (/^(?:[a-z]:[\\/]|\\\\)/iu.test(source) ? win32 : posix).basename(source) || source;
				return <ListItem key={backup}>
					<Button variant="ghost" className="scribe-backup-folder" aria-label={`${text.openDirectory} · ${source}`}
						aria-description={backup} onClick={() => void openFolder(backup)}>
						<Icon name={fileIcon(name)} />
						<bdi ref={element => { if (element) setTooltip(element, `${source}\n${backup}`); }}>{name}</bdi>
						<Icon name="folder-open" />
					</Button>
				</ListItem>;
			})}
		</ul>
	</MetricPopover>;
}
