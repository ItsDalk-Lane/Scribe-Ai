import assert from 'node:assert/strict';
import test from 'node:test';
import type { Modal, Workspace } from 'obsidian';
import { normalizePanelLocation } from '../../orchestration/settings/panelLocation';
import { PositionedView } from '../positionedView';

interface TestLeaf {
	getRoot: () => object;
	setViewState: (state: { type: string }) => Promise<void>;
	detach: () => void;
}

void test('a panel reuses its current surface and replaces it across both sidebars, tabs and a modal', async () => {
	const left = {};
	const right = {};
	const editor = {};
	const leaves: TestLeaf[] = [];
	let active: TestLeaf | undefined;
	let appliedType = '';
	let modalCount = 0;
	let fail = false;
	let leftReveal: Promise<void> | undefined;
	function createLeaf(root: object): TestLeaf {
		const leaf = {
			getRoot: () => root,
			async setViewState(state: { type: string }) {
				if (fail) throw new Error('view failed to load');
				appliedType = state.type;
			},
			detach: () => { leaves.splice(leaves.indexOf(leaf), 1); },
		};
		leaves.push(leaf);
		return leaf;
	}
	const workspace = {
		leftSplit: left, rightSplit: right, rootSplit: editor,
		getLeavesOfType: () => [...leaves],
		getLeftLeaf: () => createLeaf(left),
		getRightLeaf: () => createLeaf(right),
		getLeaf: (mode: string) => { assert.equal(mode, 'tab'); return createLeaf(editor); },
		revealLeaf: async (leaf: TestLeaf) => {
			if (leaf.getRoot() === left) await leftReveal;
			active = leaf;
		},
	} as unknown as Workspace;
	const panel = new PositionedView(workspace, 'scribe-usage-view', onClose => {
		modalCount++;
		return { close() { modalCount--; onClose(); } } as Modal;
	});

	await panel.open(normalizePanelLocation(undefined));
	assert.equal(appliedType, 'scribe-usage-view');
	assert.equal(active?.getRoot(), right);
	const original = active;
	await panel.open('right-sidebar');
	assert.equal(active, original);
	fail = true;
	await assert.rejects(panel.open('left-sidebar'), /failed to load/);
	assert.deepEqual(leaves, [original]);
	fail = false;
	await panel.open('left-sidebar');
	assert.equal(leaves.length, 1);
	assert.equal(active?.getRoot(), left);
	await panel.open('editor-tab');
	assert.equal(leaves.length, 1);
	assert.equal(active?.getRoot(), editor);
	await Promise.all([panel.open('modal'), panel.open('modal')]);
	assert.equal(leaves.length, 0);
	assert.equal(modalCount, 1);
	await panel.open('right-sidebar');
	assert.equal(leaves.length, 1);
	assert.equal(modalCount, 0);
	let releaseLeft = () => {};
	leftReveal = new Promise<void>(resolve => { releaseLeft = resolve; });
	const openLeft = panel.open('left-sidebar');
	const openEditor = panel.open('editor-tab');
	assert.equal(panel.open('editor-tab'), openEditor);
	releaseLeft();
	await Promise.all([openLeft, openEditor]);
	assert.equal(active?.getRoot(), editor);
	assert.deepEqual(leaves, [active]);
	await panel.open('modal');
	panel.dispose();
	assert.equal(modalCount, 0);
});
