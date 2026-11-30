// Use real animation frames for components that finish closing after paint.
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { measureStyles } from './ui-probe-styles.mjs';
import { checkUiStates } from './ui-state-contracts.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const [chrome, page, ...subjects] = process.argv.slice(2);
const browser = spawn(chrome, ['--headless','--no-first-run','--disable-gpu','--disable-background-networking',
  '--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows',
  '--disable-popup-blocking','--remote-debugging-pipe','--window-size=900,700','--user-data-dir=' + path.resolve('profile')],
  {stdio:['ignore','ignore','ignore','pipe','pipe']});
let id = 0, buffer = '';
const replies = new Map();
browser.stdio[4].setEncoding('utf8').on('data', data => {
  buffer += data;
  let end;
  while ((end = buffer.indexOf('\0')) >= 0) {
    const message = JSON.parse(buffer.slice(0,end));
    buffer = buffer.slice(end + 1);
    const pending = replies.get(message.id);
    if (pending) {
      replies.delete(message.id);
      if (message.error) pending.reject(Error(message.error.message));
      else pending.resolve(message.result);
    }
  }
});
browser.on('exit', () => {
  for (const pending of replies.values()) pending.reject(Error('The isolated browser exited'));
  replies.clear();
});
function send(method, params, sessionId) {
  return new Promise((resolve,reject) => {
    replies.set(++id, {resolve,reject});
    browser.stdio[3].write(JSON.stringify({id,method,params,sessionId}) + '\0');
  });
}
try {
  for (const subject of subjects) {
    const {targetId} = await send('Target.createTarget',{url:'about:blank',newWindow:true});
    const {sessionId} = await send('Target.attachToTarget',{targetId,flatten:true});
    await send('Page.navigate',{url:page+'#'+subject},sessionId);
    if (subject === 'state-contracts') {
      await checkUiStates((method, params) => send(method, params, sessionId));
      await send('Target.closeTarget',{targetId});
      continue;
    }
    if (subject.startsWith('styles-')) {
      await measureStyles((method, params) => send(method, params, sessionId), subject);
      await send('Target.closeTarget',{targetId});
      continue;
    }
    const deadline = Date.now() + 10000;
    let html;
    do {
      await delay(100);
      const {result} = await send('Runtime.evaluate',{expression:"document.querySelector('pre[data-outcome]') && document.documentElement.outerHTML",returnByValue:true},sessionId);
      html = result.value;
      if (!html && ['interaction-nonModal','overlap-nonModal','shared-nonModal','sameRoot-nonModal','subOutside-nonModal','menu-nonModal','gallery'].includes(subject)) {
        const {result: ready} = await send('Runtime.evaluate',{expression:"document.querySelector('pre[data-needs-click]')?.dataset.needsClick"},sessionId);
        if (ready.value) {
          const [x,y] = ready.value.split(',').map(Number);
          for (const type of ['mousePressed','mouseReleased']) {
            await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1},sessionId);
          }
        }
      }
    } while (!html && Date.now() < deadline);
    if (!html) throw Error('Timed out waiting for ' + subject);
    await writeFile(subject+'.html', html);
    await send('Target.closeTarget',{targetId});
  }
} finally {
  browser.kill();
}
