export const centerStyles = `/* 仅作用于记忆中心。主题颜色、字号和焦点沿用 Obsidian。 */
.modal.scribe-memory-manager.scribe-memory-v2-modal {
	width: min(1120px, 94vw);
	max-width: 96vw;
	height: min(850px, 92vh);
	max-height: 96vh;
	display: flex;
	flex-direction: column;
}
.scribe-memory-v2-modal .modal-content {
	min-height: 0;
	flex: 1 1 auto;
	display: flex;
	flex-direction: column;
	overflow: hidden;
}
.scribe-memory-v2.mvc-center {
	--mvc-gap: var(--size-4-3, 12px);
	--mvc-pad: var(--size-4-4, 16px);
	--mvc-small: var(--font-ui-small, 13px);
	--mvc-border: var(--background-modifier-border);
	--mvc-soft: var(--background-secondary);
	--mvc-radius: var(--radius-m, 8px);
	--mvc-active: var(--background-modifier-active-hover);
	container-name: memory-center;
	container-type: inline-size;
	display: flex;
	flex-direction: column;
	flex: 1 1 auto;
	min-height: 0;
	min-width: 0;
	width: 100%;
	height: 100%;
	line-height: 1.55;
	font-size: var(--font-ui-medium);
	color: var(--text-normal);
	background: var(--background-primary);
	overflow: hidden;
	overflow-wrap: anywhere;
}
.mvc-center :is(.mvc-panel, .mvc-head, .mvc-split, .mvc-inspector, .mvc-list, .mvc-actions, .mvc-history, .mvc-stack, .mvc-pair > *, .mvc-between > *) {
	min-width: 0;
	min-height: 0;
	box-sizing: border-box;
}
.mvc-center :is(.mvc-stack, .mvc-head, .mvc-history, .mvc-list, .mvc-empty) :is(h2,h3,p) {
	margin: 0;
}
.mvc-center :is(.mvc-history, .mvc-editor, .mvc-detail) h2 {
	font-size: var(--font-ui-large, 18px);
	font-weight: var(--font-semibold, 600);
	line-height: 1.4;
}
.mvc-center :is(.mvc-history, .mvc-editor, .mvc-detail) h3 {
	font-size: var(--font-ui-medium);
	font-weight: var(--font-semibold, 600);
}
.mvc-center :is(.mvc-head, .mvc-history, .mvc-split) :is(small,.mvc-caption) {
	color: var(--text-muted);
	font-size: var(--mvc-small);
	font-variant-numeric: tabular-nums;
	line-height: 1.5;
}
.mvc-center :is(.mvc-split, .mvc-history) :is(.mvc-text, .mvc-caption, .mvc-preview, .mvc-source, .mvc-detail h2) {
	user-select: text;
}
.mvc-center .mvc-text {
	white-space: pre-wrap;
	word-break: normal;
	overflow-wrap: anywhere;
}
.mvc-center :is(.mvc-section,.mvc-source,.mvc-preview,.mvc-callout) > :is(p,.mvc-caption,small) {
	display: block;
	margin-block: var(--size-4-1, 4px);
}
.mvc-center .mvc-stack {
	display: flex;
	flex-direction: column;
	align-items: stretch;
	gap: var(--mvc-gap);
}
.mvc-center .mvc-stack > :is(.scribe-ui-button, .scribe-ui-select-trigger) {
	align-self: flex-start;
}
.mvc-center :is(.mvc-between,.mvc-actions,.mvc-modes,.mvc-tabs,.mvc-facet,.mvc-sections) {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: var(--size-4-2, 8px);
}
.mvc-center .mvc-between { justify-content: space-between; }
.mvc-center :is(.mvc-head, .mvc-history, .mvc-split) :is(.scribe-ui-button, .scribe-ui-input, .scribe-ui-select-trigger) {
	max-width: 100%;
	min-width: 0;
}
.mvc-center :is(.mvc-detail,.mvc-editor,.mvc-history-content,.mvc-estimate) .scribe-ui-button {
	white-space: normal;
	overflow-wrap: anywhere;
	height: auto;
	min-height: var(--input-height, 30px);
}
.mvc-center :is(.mvc-head,.mvc-split,.mvc-history) :is(summary,button):not(:disabled) { cursor: pointer; }
.mvc-center :is(.mvc-head,.mvc-split,.mvc-history) :is(button,input,textarea,summary,[tabindex]):focus-visible {
	outline: 2px solid var(--interactive-accent);
	outline-offset: -2px;
}
.mvc-center [role="alert"] { color: var(--text-error); }
.mvc-center .mvc-head {
	display: flex;
	flex-direction: column;
	flex: 0 0 auto;
	gap: var(--size-4-2, 8px);
	max-height: 46%;
	overflow-y: auto;
	padding: 2px 2px 0;
	border-bottom: 1px solid var(--mvc-border);
}
.mvc-center .mvc-location {
	display: flex;
	flex: 1 1 15em;
	gap: var(--size-4-2, 8px);
	align-items: center;
}
.mvc-center .mvc-location > small {
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
	min-width: 0;
	direction: rtl;
	text-align: left;
	unicode-bidi: plaintext;
}
.mvc-center .mvc-tabs {
	flex-wrap: nowrap;
	overflow-x: auto;
	flex-shrink: 0;
	gap: var(--size-4-1, 4px);
	padding-top: 2px;
}
.mvc-center .mvc-tabs .scribe-ui-button {
	flex: none;
	border-radius: var(--mvc-radius) var(--mvc-radius) 0 0;
	padding-inline: var(--mvc-gap);
	height: calc(var(--input-height, 30px) + 6px);
	color: var(--text-muted);
}
.mvc-center :is(.mvc-tabs [aria-selected="true"], .mvc-sections [aria-pressed="true"], .mvc-modes [aria-pressed="true"]) {
	color: var(--text-accent);
	font-weight: var(--font-semibold, 600);
	background-color: var(--mvc-active);
}
.mvc-center .mvc-tabs [aria-selected="true"] { box-shadow: inset 0 -2px var(--interactive-accent); }
.mvc-center .mvc-panel {
	flex: 1 1 auto;
	overflow-y: auto;
	overscroll-behavior: contain;
}
.mvc-center .mvc-panel:is([data-page="settings"],[data-page="sent"]) { padding: var(--mvc-pad) 2px; }
.mvc-center .mvc-panel:is([data-page="list"],[data-page="history"]) { overflow: hidden; }
.mvc-center .mvc-split {
	display: grid;
	grid-template-columns: minmax(288px, 35%) minmax(0, 1fr);
	height: 100%;
}
.mvc-center .mvc-list {
	display: flex;
	flex-direction: column;
	overflow: hidden;
	border-inline-end: 1px solid var(--mvc-border);
	padding-inline-end: var(--mvc-gap);
}
.mvc-center .mvc-filters {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: var(--size-4-2, 8px);
	padding-top: var(--mvc-gap);
	flex-shrink: 0;
}
.mvc-center .mvc-facet { flex-wrap: nowrap; gap: var(--size-4-1, 4px); }
.mvc-center .mvc-facet > * { flex: 1 1 0; min-width: 0; }
.mvc-center .mvc-facet > :first-child { flex-grow: 1.15; }
.mvc-center .mvc-facet > * > span {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.mvc-center .mvc-search { width: 100%; }
.mvc-center .mvc-modes { gap: 2px; }
.mvc-center .mvc-modes > .scribe-ui-button {
	flex: 1 0 auto;
	padding-inline: var(--size-4-2, 8px);
}
.mvc-center .mvc-results {
	flex: 1 1 auto;
	min-height: 0;
	overflow-y: auto;
	overscroll-behavior: contain;
	padding: var(--size-4-2, 8px) 2px;
}
.mvc-center .mvc-results > small { display: block; margin-bottom: var(--size-4-2, 8px); }
.mvc-center .mvc-item {
	display: flex;
	align-items: center;
	border-radius: var(--mvc-radius);
	margin-bottom: var(--size-4-1, 4px);
}
.mvc-center .mvc-item:hover { background-color: var(--background-modifier-hover); }
.mvc-center .mvc-item[data-selected="true"] {
	background-color: var(--mvc-active);
	box-shadow: inset 3px 0 var(--interactive-accent);
}
.mvc-center .mvc-results > .mvc-item > button.scribe-ui-button.mvc-choose {
	box-sizing: border-box;
	min-block-size: calc(4.75em + 2 * var(--mvc-gap) + 6px);
	max-block-size: none;
	line-height: 1.5;
	justify-content: flex-start;
	display: flex;
	flex: 1 1 auto;
	flex-direction: column;
	align-items: flex-start;
	gap: 3px;
	height: auto;
	text-align: start;
	white-space: normal;
	padding: var(--mvc-gap);
	background: transparent;
	color: var(--text-normal);
}
.mvc-center .mvc-item[draggable="true"] > .mvc-choose { cursor: grab; }
.mvc-center .mvc-item > .mvc-choose > * {
	flex-shrink: 0;
	max-inline-size: 100%;
}
.mvc-center .mvc-item-title {
	display: flex;
	align-items: baseline;
	gap: 6px;
	font-weight: var(--font-semibold, 600);
	width: 100%;
}
.mvc-center .mvc-item-title bdi {
	display: -webkit-box;
	-webkit-box-orient: vertical;
	-webkit-line-clamp: 2;
	overflow: hidden;
}
.mvc-center .mvc-item-title .scribe-ui-icon { color: var(--text-accent); }
.mvc-center .mvc-order {
	display: flex;
	flex-direction: column;
	align-self: center;
	padding-inline-end: var(--size-4-1, 4px);
}
.mvc-center .mvc-order .scribe-ui-button { padding: 4px; }
.mvc-center .mvc-estimate {
	flex: 0 1 auto;
	border-top: 1px solid var(--mvc-border);
	overflow-y: auto;
	max-height: 36%;
	padding-block: var(--size-4-2, 8px);
	font-size: var(--mvc-small);
}
.mvc-center .mvc-inspector, .mvc-center .mvc-history-content {
	padding: var(--mvc-pad);
	overflow-y: auto;
	min-width: 0;
	min-height: 0;
	overscroll-behavior: contain;
}
.mvc-center .mvc-back { display: none; }
.mvc-center .mvc-empty {
	display: flex;
	align-items: center;
	justify-content: center;
	flex-direction: column;
	color: var(--text-muted);
	gap: var(--mvc-gap);
	min-height: 10em;
	text-align: center;
	height: 100%;
}
.mvc-center .mvc-badge {
	display: inline-flex;
	align-items: center;
	gap: var(--size-4-1, 4px);
	border-radius: var(--radius-s);
	padding: 2px var(--size-4-2, 8px);
	background: var(--mvc-soft);
	font-size: var(--mvc-small);
	color: var(--text-accent);
}
.mvc-center :is(.mvc-preview, .mvc-callout) {
	min-width: 0;
	background-color: var(--mvc-soft);
	border-radius: var(--mvc-radius);
	padding: var(--mvc-gap);
}
.mvc-center .mvc-callout {
	border-inline-start: 3px solid var(--text-warning, var(--interactive-accent));
}
.mvc-center .mvc-callout[role="alert"] { border-color: var(--text-error); }
.mvc-center .mvc-pair, .mvc-center .mvc-meters {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: var(--mvc-gap);
}
.mvc-center .mvc-pair > div {
	padding: var(--mvc-gap);
	border: 1px solid var(--mvc-border);
	border-radius: var(--mvc-radius);
}
.mvc-center .mvc-stack label:not(.mvc-check) {
	display: flex;
	flex-direction: column;
	gap: var(--size-4-1, 4px);
	font-size: var(--mvc-small);
	color: var(--text-muted);
}
.mvc-center .mvc-stack label:not(.mvc-check) > :is(button,input,textarea) { width: 100%; }
.mvc-center .mvc-check {
	display: inline-flex;
	align-items: center;
	gap: var(--size-4-2, 8px);
	font-size: var(--mvc-small);
	color: var(--text-normal);
	cursor: pointer;
}
.mvc-center .mvc-check > input { flex-shrink: 0; margin: 0; }
.mvc-center .mvc-budget {
	display: flex;
	flex-direction: column;
	gap: 5px;
	margin-block-start: var(--size-4-2, 8px);
	font-size: var(--mvc-small);
	font-variant-numeric: tabular-nums;
}
.mvc-center .mvc-budget meter {
	width: 100%;
	height: 10px;
	accent-color: var(--interactive-accent);
}
.mvc-center .mvc-budget meter::-webkit-meter-bar { background: var(--background-modifier-border); border: 0; }
.mvc-center .mvc-budget meter::-webkit-meter-optimum-value { background: var(--interactive-accent); }
.mvc-center .mvc-section { border-top: 1px solid var(--mvc-border); padding-top: var(--mvc-gap); }
.mvc-center .mvc-source {
	border-inline-start: 2px solid var(--mvc-border);
	margin-block: var(--size-4-2, 8px);
	padding-inline-start: var(--mvc-gap);
}
.mvc-center :is(.mvc-split,.mvc-history) summary { font-weight: var(--font-medium, 500); padding-block: 4px; }
.mvc-center :is(.mvc-split,.mvc-history) details[open] > summary { margin-bottom: 6px; }
.mvc-center .mvc-history {
	display: grid;
	grid-template-columns: minmax(150px, 21%) minmax(0, 1fr);
	height: 100%;
}
.mvc-center .mvc-sections {
	align-content: flex-start;
	align-items: stretch;
	flex-direction: column;
	flex-wrap: nowrap;
	overflow-y: auto;
	padding: var(--mvc-pad) var(--mvc-gap) var(--mvc-gap) 0;
	border-inline-end: 1px solid var(--mvc-border);
}
.mvc-center .mvc-sections .scribe-ui-button {
	flex-shrink: 0;
	justify-content: flex-start;
	white-space: normal;
	text-align: start;
	min-height: var(--input-height, 30px);
	height: auto;
	padding-block: 6px;
}
@container memory-center (max-width: 740px) {
	.mvc-center .mvc-split { display: flex; flex-direction: column; }
	.mvc-center .mvc-list,
	.mvc-center .mvc-inspector { width: 100%; flex: 1 1 auto; padding-inline: 2px; border: 0; }
	.mvc-center .mvc-split[data-detail="true"] .mvc-list,
	.mvc-center .mvc-split[data-detail="false"] .mvc-inspector { display: none; }
	.mvc-center .mvc-back { display: block; margin-block-end: var(--mvc-gap); }
	.mvc-center .mvc-history { display: grid; grid-template-columns: minmax(0,1fr); grid-template-rows: auto minmax(0,1fr); }
	.mvc-center .mvc-sections {
		flex-direction: row;
		flex-wrap: nowrap;
		overflow-x: auto;
		padding: var(--size-4-2, 8px) 0;
		border: 0;
		border-bottom: 1px solid var(--mvc-border);
	}
	.mvc-center .mvc-history-content { padding-inline: 2px; }
	.mvc-center .mvc-head .mvc-location { flex: 1 1 100%; }
	.mvc-center .mvc-tabs .scribe-ui-button { padding-inline: var(--size-4-2, 8px); }
}
@container memory-center (max-width: 520px) {
	.mvc-center .mvc-pair, .mvc-center .mvc-meters { grid-template-columns: minmax(0,1fr); }
	.mvc-center .mvc-tabs .scribe-ui-icon { display: none; }
	.mvc-center .mvc-head .mvc-actions { gap: var(--size-4-1, 4px); }
	.mvc-center .mvc-tabs { gap: 2px; flex-wrap: wrap; }
	.mvc-center .mvc-tabs .scribe-ui-button { flex: 1 1 auto; }
	.mvc-center .mvc-tabs .scribe-ui-button { font-size: var(--mvc-small); }
	.mvc-center .mvc-head .mvc-location small { display: none; }
}
@media (max-height: 640px) {
	.mvc-center .mvc-list { overflow-y: auto; }
	.mvc-center .mvc-results { min-height: 8em; }
	.mvc-center .mvc-estimate { min-height: 2.75em; }
	.mvc-center .mvc-head { max-height: 40%; }
}
`;
