export const VIEW_START_HEIGHT = 240;
export const VIEW_MIN_HEIGHT = 96;
export const VIEW_MAX_HEIGHT = 10_000;
export const VIEW_PAINT_GUTTER = 5;

export const VIEW_PREFERENCES = 'contextIsolation=yes,sandbox=yes,nodeIntegration=no,nodeIntegrationInSubFrames=no,webviewTag=no,webSecurity=yes';
export const VIEW_PARTITION = 'scribe-ai-view';
export const VIEW_MESSAGE_PREFIX = '__scribe_view__ ';

/** 与 ZCode Gen UI 对齐的外部静态资源白名单：仅允许静态脚本、样式、字体和图片，数据请求一律阻断。 */
export const VIEW_STATIC_DOMAINS = [
	'cdnjs.cloudflare.com',
	'esm.sh',
	'cdn.jsdelivr.net',
	'unpkg.com',
	'fonts.googleapis.com',
	'fonts.gstatic.com',
	'fonts.bunny.net',
	'zcode.z.ai',
] as const;

const cdnOrigins = VIEW_STATIC_DOMAINS.map((domain) => `https://${domain}`).join(' ');

const sharedCspDirectives = [
	"default-src 'none'",
	`script-src 'self' 'unsafe-inline' blob: data: ${cdnOrigins}`,
	`style-src 'self' 'unsafe-inline' ${cdnOrigins}`,
	`img-src 'self' data: blob: ${cdnOrigins}`,
	`media-src 'self' data: blob: ${cdnOrigins}`,
	`font-src 'self' data: ${cdnOrigins}`,
	"connect-src 'none'",
	"frame-src 'none'",
	"base-uri 'self'",
	"worker-src 'self' blob:",
	"object-src 'none'",
	"form-action 'none'",
];

export const VIEW_META_CSP = sharedCspDirectives.join('; ');
export const VIEW_HEADER_CSP = [...sharedCspDirectives, "frame-ancestors 'none'"].join('; ');

export interface ViewTheme {
	mode: 'light' | 'dark';
	vars: Record<string, string>;
}

export interface VendorResource {
	url: string;
	file: string;
}

const VENDOR_FILE_PATTERN = /^[a-z0-9][a-z0-9.-]*\.js$/u;
const FRAGMENT_MARKER = '<!--__INLINE_VISUALIZATION_FRAGMENT__-->';

/**
 * 把 Obsidian 的界面表面变量映射到 visualize 技能样式表期望的宿主变量上。
 * --gen-ui-primary / --color-text-info 等主控色与图表系列色保留 visualize.css 经过深浅对比度校准的默认值，
 * 避免第三方社区主题的淡色/低对比强调色导致按钮、滑块或图表主系列失真。
 */
const hostThemeProbes: ReadonlyArray<readonly [target: string, property: string, source: string]> = [
	['--color-background-primary', 'background-color', 'var(--background-primary)'],
	['--color-background-secondary', 'background-color', 'var(--background-secondary)'],
	['--color-text-primary', 'color', 'var(--text-normal)'],
	['--color-text-secondary', 'color', 'var(--text-muted)'],
	['--color-border-primary', 'border-top-color', 'var(--background-modifier-border)'],
	['--color-border-secondary', 'border-top-color', 'var(--background-modifier-border-hover)'],
	['--gen-ui-secondary', 'background-color', 'var(--background-modifier-hover)'],
	['--gen-ui-card', 'background-color', 'var(--background-secondary)'],
	['--gen-ui-card-border', 'border-top-color', 'var(--background-modifier-border)'],
	['--gen-ui-input', 'background-color', 'var(--background-primary)'],
	['--gen-ui-input-focused', 'background-color', 'var(--background-primary)'],
	['--gen-ui-input-border', 'border-top-color', 'var(--background-modifier-border)'],
	['--gen-ui-input-border-hover', 'border-top-color', 'var(--background-modifier-border-hover)'],
	['--gen-ui-foreground-subtlest', 'color', 'var(--text-faint)'],
	['--gen-ui-hover', 'background-color', 'var(--background-modifier-hover)'],
	['--gen-ui-selected', 'background-color', 'var(--background-modifier-hover)'],
	['--font-text-md-size', 'font-size', 'var(--font-text-size)'],
	['--font-text-sm-size', 'font-size', 'var(--font-ui-small)'],
	['--border-radius-sm', 'border-top-left-radius', 'var(--radius-s)'],
	['--border-radius-md', 'border-top-left-radius', 'var(--radius-m)'],
	['--border-radius-lg', 'border-top-left-radius', 'var(--radius-l)'],
	['--border-radius-xl', 'border-top-left-radius', 'var(--radius-xl)'],
	['--font-sans', 'font-family', 'var(--font-text, var(--font-interface))'],
	['--font-mono', 'font-family', 'var(--font-monospace)'],
];

function sanitizeCssValue(value: string): string | undefined {
	const cleaned = value.trim();
	if (!cleaned || /[;<>{}\r\n]/u.test(cleaned)) return;
	return cleaned;
}

/** 在卡片所在节点临时探针解析 Obsidian 主题变量，拿到真实计算后的颜色、圆角和字号。 */
export function readViewTheme(element: HTMLElement): ViewTheme {
	const doc = element.ownerDocument;
	const win = doc.defaultView;
	const mode: 'light' | 'dark' = doc.body?.classList.contains('theme-dark') ? 'dark' : 'light';
	const vars: Record<string, string> = {};
	if (!win) return { mode, vars };
	const probe = element.createSpan({ cls: 'scribe-view-probe', attr: { 'aria-hidden': 'true' } });
	try {
		for (const [target, property, source] of hostThemeProbes) {
			probe.style.removeProperty(property);
			probe.style.setProperty(property, source);
			const resolved = sanitizeCssValue(win.getComputedStyle(probe).getPropertyValue(property));
			if (resolved) vars[target] = resolved;
		}
	} finally {
		probe.remove();
	}
	return { mode, vars };
}

export function sameViewTheme(left: ViewTheme, right: ViewTheme): boolean {
	if (left.mode !== right.mode) return false;
	const leftKeys = Object.keys(left.vars);
	const rightKeys = Object.keys(right.vars);
	if (leftKeys.length !== rightKeys.length) return false;
	return leftKeys.every((key) => left.vars[key] === right.vars[key]);
}

export function parseVendorManifest(raw: string): VendorResource[] {
	const parsed = JSON.parse(raw) as { resources?: unknown };
	if (!Array.isArray(parsed?.resources)) throw new Error('技能自带库清单格式无效。');
	const seenUrls = new Set<string>();
	const seenFiles = new Set<string>();
	const resources: VendorResource[] = [];
	for (const entry of parsed.resources) {
		if (!entry || typeof entry !== 'object') throw new Error('技能自带库清单条目无效。');
		const url = (entry as { url?: unknown }).url;
		const file = (entry as { file?: unknown }).file;
		if (typeof url !== 'string' || !url.startsWith('https://') || typeof file !== 'string' || !VENDOR_FILE_PATTERN.test(file)) {
			throw new Error('技能自带库清单包含无效地址或文件名。');
		}
		if (seenUrls.has(url) || seenFiles.has(file)) throw new Error('技能自带库清单存在重复条目。');
		seenUrls.add(url);
		seenFiles.add(file);
		resources.push({ url, file });
	}
	return resources;
}

export function rewriteVendorUrls(html: string, vendor: readonly VendorResource[], vendorBasePath: string): string {
	let output = html;
	for (const { url, file } of vendor) {
		if (output.includes(url)) {
			output = output.replaceAll(url, `${vendorBasePath}/${file}`);
		}
	}
	return output;
}

function escapeAttribute(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;');
}

function safeStyleBlock(css: string): string {
	return css.replace(/<\/style/giu, '<\\/style');
}

/** 沙箱页面内的阶段一运行时：内容高度自适配、防导航、以及与 visualize 技能兼容的 window.zcode 最小接口。 */
function buildGuestRuntime(mode: 'light' | 'dark'): string {
	return [
		'(function(){',
		'var PREFIX=' + JSON.stringify(VIEW_MESSAGE_PREFIX) + ';',
		'var theme=' + JSON.stringify(mode) + ';',
		'var widgetState={modelContent:null,privateContent:null};',
		'function send(payload){try{console.log(PREFIX+JSON.stringify(payload));}catch(_e){}}',
		'window.zcode={',
		'  get widgetState(){return widgetState;},',
		'  setWidgetState:function(next){',
		'    if(next&&typeof next==="object"){',
		'      widgetState={modelContent:next.modelContent===undefined?null:next.modelContent,privateContent:next.privateContent===undefined?null:next.privateContent};',
		'    }',
		'    return Promise.resolve(widgetState);',
		'  },',
		'  sendFollowUpMessage:function(){return Promise.resolve();},',
		'  openExternal:function(){return Promise.resolve();}',
		'};',
		'function emitGlobals(){',
		'  try{window.dispatchEvent(new CustomEvent("zcode:set_globals",{detail:{globals:{theme:theme,widgetState:widgetState}}}));}catch(_e){}',
		'}',
		'document.addEventListener("click",function(event){',
		'  var target=event.target;',
		'  var link=target&&target.closest?target.closest("a[href]"):null;',
		'  if(!link)return;',
		'  var href=link.getAttribute("href")||"";',
		'  if(href&&!href.startsWith("#"))event.preventDefault();',
		'},true);',
		'function observeContentSize(){',
		'  var body=document.body;',
		'  if(!body)return;',
		'  var range=document.createRange();',
		'  var previous;',
		'  var frame;',
		'  var roots=new Set();',
		'  function report(){',
		'    frame=undefined;',
		'    var style=getComputedStyle(body);',
		'    var top=parseFloat(style.paddingTop)||0;',
		'    var bottom=parseFloat(style.paddingBottom)||0;',
		'    var contentTop=body.getBoundingClientRect().top+top;',
		'    var children=Array.from(roots);',
		'    var extent=0;',
		'    if(children.length===0){',
		'      range.selectNodeContents(body);',
		'      extent=range.getBoundingClientRect().height;',
		'    }else if(children.length===1){',
		'      var child=children[0];',
		'      var rect=child.getBoundingClientRect();',
		'      extent=Math.max(child.scrollHeight,rect.height)+Math.max(0,rect.top-contentTop);',
		'    }else{',
		'      for(var i=0;i<children.length;i++){',
		'        extent=Math.max(extent,children[i].getBoundingClientRect().bottom-contentTop);',
		'      }',
		'    }',
		'    var next={height:extent+top+bottom,width:innerWidth,viewport:innerHeight};',
		'    var last=previous;',
		'    previous=next;',
		'    if(last&&next.width===last.width&&Math.abs((next.height-last.height)-(next.viewport-last.viewport))<1)return;',
		'    send({type:"height",height:Math.ceil(next.height)});',
		'  }',
		'  function schedule(){if(frame===undefined)frame=requestAnimationFrame(report);}',
		'  var sizes=new ResizeObserver(schedule);',
		'  function refreshRoots(){',
		'    var next=new Set(Array.from(body.children).filter(function(child){',
		'      return child.tagName!=="SCRIPT"&&child.tagName!=="STYLE"&&child.getAttribute("role")!=="tooltip";',
		'    }));',
		'    roots.forEach(function(child){if(!next.has(child))sizes.unobserve(child);});',
		'    next.forEach(function(child){if(!roots.has(child))sizes.observe(child);});',
		'    roots=next;',
		'    schedule();',
		'  }',
		'  sizes.observe(body);',
		'  refreshRoots();',
		'  var observer=new MutationObserver(refreshRoots);',
		'  observer.observe(body,{childList:true});',
		'  window.addEventListener("resize",schedule);',
		'  window.addEventListener("load",schedule);',
		'  if(document.fonts&&document.fonts.ready)document.fonts.ready.then(schedule,function(){});',
		'  window.addEventListener("pagehide",function(){',
		'    sizes.disconnect();',
		'    observer.disconnect();',
		'    window.removeEventListener("resize",schedule);',
		'    if(frame!==undefined)cancelAnimationFrame(frame);',
		'  },{once:true});',
		'}',
		'if(document.readyState==="loading"){',
		'  document.addEventListener("DOMContentLoaded",function(){emitGlobals();observeContentSize();},{once:true});',
		'}else{emitGlobals();observeContentSize();}',
		'})();',
	].join('');
}

export interface BuildInteractiveViewDocumentInput {
	fragment: string;
	theme: ViewTheme;
	css: string;
	kitHtml: string;
	vendor: readonly VendorResource[];
	vendorBasePath: string;
	calendarScriptPath?: string;
}

export function buildInteractiveViewDocument(input: BuildInteractiveViewDocumentInput): string {
	const rootStyle = [
		`color-scheme:${input.theme.mode}`,
		...Object.entries(input.theme.vars).map(([name, value]) => `${name}:${value}`),
	].join(';');
	const rewrittenFragment = rewriteVendorUrls(input.fragment, input.vendor, input.vendorBasePath);
	const kitWithoutMarker = input.kitHtml.replace(FRAGMENT_MARKER, '');
	const rewrittenKit = rewriteVendorUrls(kitWithoutMarker, input.vendor, input.vendorBasePath);
	const needsCalendar = Boolean(input.calendarScriptPath) && /viz-calendar/iu.test(rewrittenFragment);
	const calendarTag = needsCalendar && input.calendarScriptPath
		? `<script src="${escapeAttribute(input.calendarScriptPath)}"></script>`
		: '';
	return [
		'<!doctype html>',
		`<html data-theme="${input.theme.mode}" style="${escapeAttribute(rootStyle)}">`,
		'<head>',
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		`<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(VIEW_META_CSP)}">`,
		`<style>${safeStyleBlock(input.css)}\n:root { --visualize-paint-gutter: ${VIEW_PAINT_GUTTER}px; --viz-fg: var(--foreground); }</style>`,
		calendarTag,
		`<script>${buildGuestRuntime(input.theme.mode)}</script>`,
		'</head>',
		'<body>',
		rewrittenFragment,
		rewrittenKit,
		'<style>html,body{scrollbar-width:none!important}html::-webkit-scrollbar,body::-webkit-scrollbar{display:none!important}</style>',
		'</body>',
		'</html>',
	].join('');
}

export function parseViewHeight(message: unknown): number | undefined {
	if (typeof message !== 'string' || !message.startsWith(VIEW_MESSAGE_PREFIX)) return;
	try {
		const payload = JSON.parse(message.slice(VIEW_MESSAGE_PREFIX.length)) as { type?: unknown; height?: unknown };
		if (payload?.type !== 'height' || typeof payload.height !== 'number' || !Number.isFinite(payload.height)) return;
		return Math.min(VIEW_MAX_HEIGHT, Math.max(VIEW_MIN_HEIGHT, Math.ceil(payload.height)));
	} catch {
		return;
	}
}
