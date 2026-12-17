import type { Workspace, WorkspaceLeaf } from 'obsidian';
import type { PanelLocation } from '../orchestration/settings/panelLocation';

/**
 * 界面落点对应的区块。模态框没有工作区分栏，调用方需要另外创建 Modal。
 */
export function locationRoot(workspace: Workspace, location: PanelLocation) {
	switch (location) {
		case 'left-sidebar': return workspace.leftSplit;
		case 'right-sidebar': return workspace.rightSplit;
		case 'editor-tab': return workspace.rootSplit;
		case 'modal': return null;
	}
}

/**
 * 按落点取出可承载视图的叶节点。模态框由调用方走 Modal 路径。
 */
export function locationLeaf(workspace: Workspace, location: PanelLocation): WorkspaceLeaf | null {
	switch (location) {
		case 'left-sidebar': return workspace.getLeftLeaf(false);
		case 'right-sidebar': return workspace.getRightLeaf(false);
		case 'editor-tab': return workspace.getLeaf('tab');
		case 'modal': return null;
	}
}
