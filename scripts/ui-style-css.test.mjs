import assert from 'node:assert/strict';
import test from 'node:test';
import { scanCss } from './ui-style-css.mjs';

function sheet(legacy = '', ui = '', tokens = 'body { --scribe-size: 6px; --scribe-color: red; }') {
	return ['/* @scribe-tokens:start */', tokens, '/* @scribe-tokens:end */', legacy,
		'/* @scribe-ui:start */', ui, '/* @scribe-ui:end */'].join('\n');
}
const byRule = (css, rule, options) => scanCss(css, options).findings.filter((finding) => finding.rule === rule);

test('S1 counts actual hex, RGB/HSL and named colors, including fallback values', () => {
	const r = byRule(sheet('.scribe-a { color:#fff; fill:#00ff0008; border:1px solid SlateBlue;'
		+ 'background:linear-gradient(rgb(0 0 0),hSlA(10,10%,5%,0.5)); outline-color:var(--scribe-color,white); }'), 'S1');
	assert.equal(r.length, 6);
	assert.deepEqual(new Set(r.map(({ line, zone }) => line + ':' + zone)), new Set(['4:legacy']));
	const clean = '.scribe-black { color:currentColor; background:transparent;'
		+ 'background-image:url("#fff/red/rgb(1)"); content:"blue; color:#f00"; animation-name:red; }';
	assert.equal(byRule(sheet(clean), 'S1').length, 0);
});

test('S2 exempts only branches inside the message Markdown; negatives, siblings and mixed rules still count', () => {
	const css = sheet('.scribe-markdown-block p, .scribe-answer-markdown blockquote { color:var(--text-normal); }\n'
		+ '.scribe-markdown-block + .scribe-settings, .scribe-markdown-block .child { color:var(--host); }\n'
		+ '.scribe-markdown-blockish a, :not(.scribe-markdown-block) { color:var(--host); }\n'
		+ '.scribe-settings:has(.scribe-markdown-block) { color:var(--host); }\n'
		+ '.scribe-markdown-block .link + a { color:var(--host); }\n'
		+ ':is(.scribe-markdown-block,.scribe-answer-markdown) :first-child { color:var(--host); }\n'
		+ '.scribe-a { color:var(--scribe-color,var(--fallback)); }', '.scribe-ui { color:var(--text-normal); }');
	assert.deepEqual(byRule(css, 'S2').map(({ line, zone }) => [line, zone]),
		[[5,'legacy'],[6,'legacy'],[7,'legacy'],[10,'legacy'],[12,'ui']]);
	assert.equal(byRule(sheet('.scribe-app { --host: 1; color:var(--scribe-color); }'), 'S2').length, 0);
});

test('S3 detects every protected property and hardcoded parts mixed with tokens, including duration lists', () => {
	const declarations = ['border-radius: var(--scribe-size) 2px', 'border-top-left-radius:50%',
		'font-size:calc(var(--scribe-size) + .2em)', 'font: var(--scribe-weight) 14px/1.5 serif',
		'box-shadow:0 2px var(--scribe-color)', 'z-index:var(--scribe-size, 4)',
		'transition: color var(--scribe-size), opacity 180ms ease', 'animation: spin var(--scribe-size, .2s) ease infinite',
		'transition-duration:var(--scribe-size),20ms', 'animation-duration:1s', 'animation: fade 1e-1s ease',
		'animation:fade var(--scribe-size) linear -0.4s', 'font:var(--scribe-weight) var(--scribe-size,12px)/1.4 serif'];
	for (const value of declarations) {
		assert.equal(byRule(sheet('.scribe-a { ' + value + '; }'), 'S3').length, 1, value);
	}
	const clean = 'border-radius:var(--scribe-size) 0; font-size:inherit; box-shadow:none; z-index:auto;'
		+ 'transition:transform var(--scribe-size) cubic-bezier(.2,0,0,1); animation:glow 0s steps(4) infinite;'
		+ 'font: 600 var(--scribe-size) / 24px serif; animation-duration:var(--scribe-size); border-radius:0.0% .0px;';
	assert.equal(byRule(sheet('.scribe-a { ' + clean + ' }'), 'S3').length, 0);
});

test('S3 still checks typed shorthand durations in Markdown, without treating easing or iteration counts as times', () => {
	const tokens = 'body { --scribe-duration:100ms; --scribe-motion:opacity var(--scribe-duration); }';
	const rule = (value) => sheet('.scribe-markdown-block a { ' + value + ' }', '', tokens);
	const rejected = [
		'transition: opacity calc(var(--anim-duration-fast) + 0ms)',
		'animation: fade calc(var(--anim-duration-fast) + 0ms)',
		'transition: opacity min(var(--host-time), var(--scribe-duration))',
		'animation: fade clamp(0s, max(var(--scribe-duration, var(--host-time)), 0ms), var(--scribe-duration))',
		'transition: color 0s, var(--scribe-motion, opacity calc(var(--host-time) + 0ms))',
		'animation: fade var(--external-duration, 0s)',
		'animation: fade infinite var(--scribe-motion, calc(var(--host-time)))',
		'transition: opacity var(--host-time, min(var(--scribe-duration), var(--scribe-duration)))',
	];
	for (const value of rejected) {
		assert.deepEqual(scanCss(rule(value)).findings.map(({ rule }) => rule), ['S3'], value);
	}
	for (const value of [
		'transition: opacity calc(var(--scribe-duration) + 0ms)',
		'animation: fade clamp(0ms, min(var(--scribe-duration), 0s), var(--scribe-duration))',
		'animation: fade var(--scribe-duration, 0s) calc(var(--host-iterations) + 1)',
		'transition: opacity var(--scribe-duration) steps(calc(var(--host-steps) + 1), end)',
		'transition: opacity var(--host-ease, ease-in)',
	]) assert.deepEqual(scanCss(rule(value)).findings, [], value);
});

test('S4 reads an actual important qualifier, not a comment, URL or quoted string', () => {
	assert.equal(byRule(sheet('.scribe-a { opacity:1 ! /* split */ IMPORTANT; }'), 'S4').length, 1);
	assert.equal(byRule(sheet('.scribe-a { content:"!important"; background-image:url("#!important"); --sample:fn(!important); /* !important */ }'), 'S4').length, 0);
});

test('S5 detects forbidden effects, scanning layers and fallback branches', () => {
	const css = sheet('.scribe-a { background:var(--scribe-color, repeating-radial-gradient(red,blue));'
		+ ' mask:conic-gradient(red,blue); -webkit-backdrop-filter:blur(1px); text-shadow:none; }');
	assert.equal(byRule(css, 'S5').length, 4);
	assert.equal(byRule(sheet('.scribe-gradient { content:"linear-gradient()"; filter:opacity(0.9); }'), 'S5').length, 0);
});

test('S6 checks each branch, positive :is/:where scope, siblings and nested at-rules, and ignores frames', () => {
	const css = sheet('@media screen { @supports (display:grid) { .scribe-a, button { opacity:.5; } } }\n'
		+ ':is(.scribe-a, div) > input, body:has(.scribe-x), :not(.scribe-hidden), .scribe-button + a { display:block; }\n'
		+ '[title=".scribe-x"], [class*="scribe-"] { display:block; }\n'
		+ '.scribe-app .item + button, :where(.scribe-a, .scribe-b) > input, :is([class^="scribe-"],[class*=" scribe-"]) { opacity:1; }\n'
		+ '@keyframes scribe-busy { from { opacity:0; } 50%, to { opacity:1; } }\n'
		+ '.scribe-app { @media screen { & .leaf, > button { color:var(--scribe-color); } } }');
	const matches = byRule(css, 'S6');
	assert.deepEqual(matches.map(({ line }) => line), [4,5,5,5,5,6,6]);
});

test('S7 follows nested variable references, forward declarations and supplied runtime names', () => {
	const css = sheet('.scribe-a { color:var(--scribe-later,var(--scribe-missing)); width:var(--scribe-runtime); }',
		'.scribe-ui { color:var(--scribe-base); --scribe-later:var(--scribe-base); }',
		'body { --scribe-base:var(--host,var(--host-fallback)); --scribe-alias:var(--scribe-unavailable); }');
	const opts = { hostVariables: new Set(['--host']), runtimeVariables: new Set(['--scribe-runtime']) };
	const { findings, warnings } = scanCss(css, opts);
	assert.equal(warnings.length, 0);
	assert.deepEqual(findings.filter((f) => f.rule === 'S7').map((f) => [f.zone,f.message]).sort(),
		[['tokens','宿主清单未定义 --host-fallback'],['tokens','未定义 --scribe-unavailable'],['legacy','未定义 --scribe-missing']].sort());
	const missing = scanCss(css, { runtimeVariables: opts.runtimeVariables });
	assert.equal(missing.warnings.length, 2);
	assert.ok(missing.warnings.every((f) => f.rule === 'S7' && f.line === 2 && f.zone === 'tokens'));
	assert.equal(byRule(sheet('.scribe-a { color:var(--scribe-color); }'), 'S7').length, 0);
});

test('token declarations run only S7, and the four top-level zone markers are structural', () => {
	const css = sheet('/* @scribe-ui:start is ordinary documentation */', '.scribe-ui { color:#fff; }',
		'body { --scribe-test:linear-gradient(white,red) !important; }');
	assert.deepEqual(scanCss(css).findings.map(({ rule, line, zone }) => [rule,line,zone]), [['S1',6,'ui']]);
	for (const invalid of [css.replace('/* @scribe-ui:start */',''),css + '\n/* @scribe-ui:end */',
		css.replace('/* @scribe-tokens:end */','/* @scribe-ui:start */'),'.global{}' + css, css + '.global{}',
		css.replace('body {','body { /* @scribe-tokens:end */'), css.replace('/* @scribe-ui:start */', '"/* @scribe-ui:start */"')]) {
		assert.throws(() => scanCss(invalid), /标记/);
	}
});

test('preserves lines for multiline values and declarations without a final semicolon', () => {
	const css = sheet('@media screen {\n.scribe-app { color:\n rgb(0 0 0); opacity:1 }\n}');
	assert.deepEqual(byRule(css, 'S1').map(({ line }) => line), [6]);
});
