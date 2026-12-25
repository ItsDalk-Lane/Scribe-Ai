import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../../ui/Button';
import { DialogActions, DialogBody, DialogHeading, DialogLayout } from '../../../ui/DialogLayout';
import { IconButton } from '../../../ui/IconButton';
import { Spinner } from '../../../ui/Spinner';
import { isImeComposing } from '../../composerKeyboard';
import { t } from '../copy';
import type { FormProps, ManageProps } from './actions';
import { Files, Export } from './Files';
import { Records } from './Records';
import { Conflict, Journal, Recovery } from './Recovery';

export type { Panel } from './actions';

const panels = { files: Files, author: Records, records: Records, export: Export, journal: Journal, recovery: Recovery, conflict: Conflict };

function ManageDialog(props: ManageProps) {
	const { desk, panel, onClose } = props;
	const Pane = panels[panel];
	const ref = useRef<HTMLDivElement>(null);
	const heading = useId();
	const pending = useRef(false);
	const [working, setWorking] = useState(false);
	const [dirty, setDirty] = useState(false);
	const [leave, setLeave] = useState(false);
	const recover = panel === 'recovery' || panel === 'conflict';
	const busy = working || !recover && desk.busy;
	const close = () => {
		if (pending.current) return;
		if (dirty) setLeave(true);
		else onClose();
	};
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		const previous = element.ownerDocument.activeElement as HTMLElement | null;
		element.focus({ preventScroll: true });
		return () => { if (previous?.isConnected) previous.focus?.({ preventScroll: true }); };
	}, []);
	const run: FormProps['run'] = (action, done) => {
		if (pending.current || busy) return;
		pending.current = true;
		setWorking(true);
		void (async () => {
			try {
				// Recovery must resolve the outstanding journal or drafts before sync is allowed.
				if (desk.dirty && !recover && panel !== 'export') await desk.sync();
				await action();
				desk.report(undefined);
				done?.();
			} catch (error) {
				desk.report(error);
			} finally {
				pending.current = false;
				setWorking(false);
			}
		})();
	};
	return <div className="scribe-novel-manage" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
		<DialogLayout className="scribe-novel-management" ref={ref} role="dialog" aria-modal="true" aria-labelledby={heading} tabIndex={-1}
			onKeyDown={event => {
				if (isImeComposing(event.nativeEvent)) return;
				if (event.key === 'Escape') {
					event.stopPropagation();
					event.preventDefault();
					if (leave) setLeave(false);
					else close();
				}
				if (event.key === 'Tab') {
					const elements = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
						'button:not(:disabled), textarea:not(:disabled), input:not(:disabled), summary',
					)).filter(element => element.getClientRects().length);
					const end = event.shiftKey ? elements.at(-1) : elements[0];
					const edge = event.shiftKey ? elements[0] : elements.at(-1);
					if (end && (event.target === edge || event.target === event.currentTarget)) {
						event.preventDefault();
						end.focus();
					}
				}
			}}>
			<header className="scribe-novel-manage-row">
				<DialogHeading id={heading}>{t(panel === 'export' ? 'manuscript' : panel)}</DialogHeading>
				{working && <Spinner/>}
				<IconButton icon="x" size="sm" variant="ghost" aria-label={t('close')} disabled={working} onClick={close}/>
			</header>
			<DialogBody className="scribe-novel-management-content">
				{desk.book.readOnly && <div role="alert">{desk.book.readOnly}</div>}
				<Pane {...props} busy={busy || leave} onDirty={setDirty} run={run}/>
			</DialogBody>
			{desk.error && <div role="alert" className="scribe-novel-manage-warning">{desk.error}</div>}
			{leave && <DialogActions>
				<span>{t('discardForm')}</span>
				<Button onClick={() => setLeave(false)}>{t('back')}</Button>
				<Button variant="danger" onClick={onClose}>{t('confirm')}</Button>
			</DialogActions>}
		</DialogLayout>
	</div>;
}

export function NovelManage(props: ManageProps) {
	return <ManageDialog key={JSON.stringify([props.desk.book.id, props.panel, props.chapterId, props.recordId])} {...props}/>;
}
