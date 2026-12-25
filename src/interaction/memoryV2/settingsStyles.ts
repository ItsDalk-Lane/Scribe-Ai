export const settingsStyles = `/* 仅作用于记忆中心设置页。色彩、控件和焦点沿用宿主主题。 */
.smv2-settings {
	--smv2-gap: var(--size-4-3, 12px);
	--smv2-pad: var(--size-4-4, 16px);
	--smv2-radius: var(--radius-m, 8px);
	container: smv2-settings / inline-size;
	display: flex;
	flex-direction: column;
	gap: var(--smv2-gap);
	color: var(--text-normal);
	line-height: var(--line-height-normal, 1.5);
	min-inline-size: 0;
	max-inline-size: 100%;
	overflow-wrap: anywhere;
	padding-block-end: var(--smv2-pad);
}
.smv2-settings :is(.smv2-topline, .smv2-actions, .smv2-scope, .smv2-heading, .smv2-value, .smv2-meter > div) {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: var(--size-4-2, 8px);
}
.smv2-settings :is(.smv2-heading, .smv2-topline, .smv2-meter > div) {
	justify-content: space-between;
}
.smv2-settings .smv2-topline {
	position: sticky;
	inset-block-start: 0;
	z-index: 1;
	background-color: var(--background-primary);
	padding-block: var(--size-2-2, 4px);
	font-size: var(--font-ui-small);
}
.smv2-settings .smv2-topline > div {
	flex: 1 1 12rem;
}
.smv2-settings :is(.smv2-vault, .smv2-section) {
	border: var(--border-width, 1px) solid var(--background-modifier-border);
	border-radius: var(--smv2-radius);
	background-color: var(--background-primary);
	min-inline-size: 0;
}
.smv2-settings .smv2-vault {
	padding: var(--smv2-pad);
}
.smv2-settings .smv2-section > summary {
	cursor: pointer;
	padding: var(--smv2-gap) var(--smv2-pad);
	color: var(--text-normal);
	border-radius: var(--smv2-radius);
	list-style-position: inside;
}
.smv2-settings .smv2-section > summary::marker {
	color: var(--text-muted);
}
.smv2-settings .smv2-section > summary > span {
	margin-inline-start: var(--smv2-gap);
	color: var(--text-muted);
	font-size: var(--font-ui-small);
	font-variant-numeric: tabular-nums;
}
.smv2-settings .smv2-section > summary:hover {
	background-color: var(--background-modifier-hover);
}
.smv2-settings :is(summary, button, [tabindex="0"], input):focus-visible {
	outline: 2px solid var(--interactive-accent);
	outline-offset: 2px;
}
.smv2-settings .smv2-section-body {
	display: flex;
	flex-direction: column;
	gap: var(--smv2-gap);
	padding: var(--smv2-gap) var(--smv2-pad) var(--smv2-pad);
	border-block-start: var(--border-width, 1px) solid var(--background-modifier-border);
}
.smv2-settings .smv2-section-body > .smv2-section {
	background-color: var(--background-secondary);
}
.smv2-settings .smv2-setting.setting-item {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: var(--smv2-gap);
	flex-wrap: wrap;
	padding-block: var(--size-4-1, 4px);
	border-block-start: none;
}
.smv2-settings .smv2-setting > .setting-item-info {
	min-width: 0;
	flex: 1 1 14rem;
	margin-inline-end: 0;
}
.smv2-settings .smv2-setting.setting-item > .setting-item-info > .setting-item-name {
	color: var(--text-normal);
}
.smv2-settings .smv2-setting > .setting-item-control {
	flex: 0 1 auto;
	flex-wrap: wrap;
	justify-content: flex-end;
	max-inline-size: 100%;
	min-width: 0;
	gap: var(--size-4-2, 8px);
}
.smv2-settings :is(.smv2-scope, .smv2-setting, .smv2-actions) button {
	max-inline-size: 100%;
}
.smv2-settings :is(.smv2-scope, .smv2-setting) button[role="combobox"] {
	max-inline-size: min(25rem, 72cqi);
	overflow: hidden;
	text-overflow: ellipsis;
}
.smv2-settings .smv2-actions button {
	height: auto;
	min-height: var(--input-height);
	white-space: normal;
	padding-block: var(--size-2-2, 4px);
}
.smv2-settings :is(p, small, .smv2-route, .smv2-job, .smv2-meter > div, .smv2-value > span) {
	margin: 0;
	color: var(--text-muted);
	font-size: var(--font-ui-small);
}
.smv2-settings .smv2-vault > p,
.smv2-settings .smv2-route {
	display: block;
	margin-block-start: var(--size-4-1, 4px);
}
.smv2-settings .smv2-state {
	display: inline-flex;
	align-items: center;
	color: var(--text-muted);
	font-size: var(--font-ui-small);
	font-weight: var(--font-medium, 500);
	gap: 0.45em;
}
.smv2-settings .smv2-state::before {
	content: "";
	width: 0.56em;
	height: 0.56em;
	border: 1px solid currentColor;
	border-radius: 50%;
}
.smv2-settings .smv2-state[data-active="true"] {
	color: var(--text-accent);
}
.smv2-settings .smv2-state[data-active="true"]::before {
	background-color: currentColor;
}
.smv2-settings .smv2-grid {
	display: grid;
	gap: var(--smv2-gap);
	grid-template-columns: repeat(auto-fit, minmax(min(11rem, 100%), 1fr));
}
.smv2-settings :is(.smv2-meter, .smv2-integer, .smv2-recipient, .smv2-destination, .smv2-confirm, .smv2-proposal, .smv2-preview) {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: var(--size-4-2, 8px);
	min-inline-size: 0;
}
.smv2-settings :is(.smv2-preview, .smv2-destination, .smv2-confirm, .smv2-proposal) {
	padding: var(--smv2-gap);
	border-radius: var(--radius-s, 5px);
	background: var(--background-secondary);
}
.smv2-settings .smv2-integer {
	align-content: end;
	font-size: var(--font-ui-small);
}
.smv2-settings .smv2-value {
	flex-wrap: nowrap;
}
.smv2-settings .smv2-value input {
	min-inline-size: 0;
	width: 100%;
	font-variant-numeric: tabular-nums;
}
.smv2-settings .smv2-value input[aria-invalid="true"] {
	border-color: var(--text-error);
}
.smv2-settings :is(.smv2-integer small[role="alert"], .smv2-topline > [role="alert"], p[role="alert"]:not(.smv2-confirm p)) {
	color: var(--text-error);
}
.smv2-settings .smv2-meter > div {
	color: var(--text-normal);
	font-variant-numeric: tabular-nums;
}
.smv2-settings .smv2-skipped {
	font-size: var(--font-ui-small);
	color: var(--text-muted);
}
.smv2-settings .smv2-skipped > summary {
	cursor: pointer;
	color: var(--text-accent);
}
.smv2-settings .smv2-skipped ul {
	padding-inline-start: 1.25rem;
}
.smv2-settings .smv2-meter progress {
	inline-size: 100%;
	max-inline-size: none;
	height: 0.55rem;
	margin: 0;
	accent-color: var(--interactive-accent);
}
.smv2-settings .smv2-recipient {
	border-block-start: var(--border-width, 1px) solid var(--background-modifier-border);
	padding-block: var(--smv2-gap);
}
.smv2-settings :is(.smv2-destination, .smv2-confirm) {
	font-size: var(--font-ui-small);
	font-variant-numeric: tabular-nums;
}
.smv2-settings .smv2-destination {
	color: var(--text-muted);
	gap: var(--size-2-2, 4px);
}
.smv2-settings .smv2-destination > strong {
	color: var(--text-normal);
}
.smv2-settings :is(.smv2-confirm, .smv2-proposal) {
	flex: 1 1 18rem;
	border-inline-start: 3px solid var(--interactive-accent);
	text-align: start;
	white-space: normal;
}
.smv2-settings .smv2-confirm > p {
	color: var(--text-normal);
}
.smv2-settings .smv2-scroll {
	overflow-x: auto;
	max-inline-size: 100%;
}
.smv2-settings .smv2-scroll table {
	width: 100%;
	border-collapse: collapse;
	font-size: var(--font-ui-small);
	font-variant-numeric: tabular-nums;
	white-space: nowrap;
}
.smv2-settings .smv2-scroll :is(th, td) {
	padding: var(--size-4-2, 8px);
	text-align: end;
	border-block-end: 1px solid var(--background-modifier-border);
}
.smv2-settings .smv2-scroll :is(th, td):first-child {
	text-align: start;
}
.smv2-settings .smv2-scroll thead {
	color: var(--text-muted);
}
.smv2-settings .smv2-scroll tfoot {
	font-weight: var(--font-semibold, 600);
}
@container smv2-settings (max-width: 30rem) {
	.smv2-settings .smv2-section > summary > span {
		display: block;
		margin-inline-start: var(--smv2-pad);
		margin-block-start: var(--size-2-2, 4px);
	}
	.smv2-settings .smv2-setting {
		flex-direction: column;
		align-items: stretch;
	}
	.smv2-settings .smv2-setting > .setting-item-info {
		flex: 0 1 auto;
	}
	.smv2-settings .smv2-setting > .setting-item-control {
		justify-content: flex-start;
	}
	.smv2-settings :is(.smv2-scope, .smv2-setting) button[role="combobox"] {
		max-inline-size: 100%;
	}
	.smv2-settings .smv2-grid {
		grid-template-columns: minmax(0, 1fr);
	}
	.smv2-settings .smv2-confirm,
	.smv2-settings .smv2-proposal {
		flex-basis: 100%;
	}
}
`;
