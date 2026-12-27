// Drives the built demo page the way a person would, button by button. Needs jsdom: JSDOM_DIR=/folder/with/node_modules
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import { createRequire } from 'node:module'; import { webcrypto } from 'node:crypto';
const { JSDOM } = createRequire((process.env.JSDOM_DIR || process.cwd()) + '/')('jsdom');
const page = fs.readFileSync(new URL('../demo/index.html', import.meta.url), 'utf8'), shell = fs.readFileSync(new URL('../www/index.html', import.meta.url), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function boot(html, script, { camera = false } = {}) {
  const w = new JSDOM(html.replace(/<script[\s\S]*?<\/script>/g, ''), { runScripts: 'outside-only', url: 'https://buy.test/', pretendToBeVisual: true }).window, log = { on: 0, off: 0 };
  Object.assign(w, { Request, Response, URL, URLSearchParams, TextEncoder }); Object.defineProperty(w, 'crypto', { value: webcrypto });
  w.console.log = () => {}; w.Element.prototype.scrollIntoView = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {}, set: () => true }); w.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,' + 'B'.repeat(4000);
  Object.defineProperty(w.HTMLMediaElement.prototype, 'srcObject', { set() {}, get() { return null; } }); Object.defineProperty(w.HTMLVideoElement.prototype, 'videoWidth', { get: () => 1280 }); Object.defineProperty(w.HTMLVideoElement.prototype, 'videoHeight', { get: () => 720 });
  w.navigator.mediaDevices = { getUserMedia: async () => { if (!camera) throw new Error('no'); log.on++; return { getTracks: () => [{ stop: () => log.off++ }] }; } };
  w.eval(script); const $ = (q) => w.document.querySelector(q);
  const p = { w, log, $, at: () => $('.screen')?.dataset.screen, text: () => $('#kiosk').textContent,
    see: async (name) => { for (let i = 0; i < 100 && p.at() !== name; i++) await wait(10); assert.equal(p.at(), name, p.text()); },
    press: (act) => { const b = $(`[data-do="${act}"]`); assert.ok(b, 'no button ' + act + ' on ' + p.at()); assert.ok(!b.disabled, act + ' is off'); b.click(); },
    off: (act) => $(`[data-do="${act}"]`).disabled,
    type: (id, v) => { const i = $('#' + id); i.value = v; i.dispatchEvent(new w.Event('input', { bubbles: true })); },
  };
  return p;
}
const demo = async (o) => { const p = boot(page, '(()=>' + /<script type="module">([\s\S]*?)<\/script>/.exec(page)[1] + ')()', o); await p.see('buy'); return p; };
const tick = (p) => { const t = p.$('#agreed'); t.checked = true; t.dispatchEvent(new p.w.Event('input', { bubbles: true })); };
async function details(p, [a, b, c] = ['Sam', 'New', 'sam@example.com']) { p.press('start'); assert.equal(p.at(), 'details'); assert.ok(p.off('photo')); p.type('firstName', a); p.type('lastName', b); p.type('email', c); assert.ok(p.off('photo')); tick(p); p.press('photo'); await p.see('photo'); await wait(20); }
test('Matt\u2019s steps: $45, Buy now, name and email, photo, pay, welcome', async () => {
  const p = await demo({ camera: true }); assert.match(p.text(), /Single entry\$45/); assert.doesNotMatch(p.text(), /day pass/i); await details(p); assert.equal(p.log.on, 1); p.press('snap'); assert.equal(p.log.off, 1); p.press('camera'); await wait(20); p.press('snap'); p.press('order'); await p.see('pay'); assert.match(p.text(), /Pay \$45 at the desk/); assert.match(p.text(), /Your name for receptionSam New/); await wait(500); assert.equal(p.at(), 'pay'); assert.equal(p.$('#kiosk input'), null);
  p.press('tap'); await p.see('welcome'); assert.match(p.text(), /Welcome to Beachouse, Sam.*You may enter\./); assert.equal(p.log.on, p.log.off);
});
test('no camera: a made-up photo in the demo', async () => { const p = await demo(); await details(p); assert.match(p.text(), /camera isn.t available/); p.press('madeup'); p.press('order'); await p.see('pay'); });
test('cancel goes back to the start and wipes everything', async () => { const p = await demo(); await details(p); p.press('madeup'); p.press('order'); await p.see('pay'); p.press('stop'); await p.see('buy'); p.press('start'); assert.equal(p.$('#email').value, ''); });
test('read the waiver and come back without losing anything', async () => { const p = await demo(); p.press('start'); p.type('firstName', 'Sam'); p.press('read'); assert.match(p.text(), /word for word/); p.press('back'); assert.equal(p.$('#firstName').value, 'Sam'); });
test('the three people to try', async () => { const want = ['welcome', 'welcome', 'reception']; await Promise.all(want.map(async (end, i) => { const p = await demo(); p.$(`[data-i="${i}"]`).click(); await p.see('details'); await wait(40); assert.equal(p.at(), 'details'); p.press('photo'); await wait(20); p.press('madeup'); p.press('order'); if (end !== 'reception') { await p.see('pay'); p.press('tap'); } await p.see(end); if (end === 'reception') assert.match(p.text(), /haven.t been charged/); })); });
test('typed text is never read as page code', async () => { const p = await demo(); await details(p, ['<img src=x>Sam', 'N', 'x@example.com']); p.press('madeup'); p.press('order'); await p.see('pay'); p.press('tap'); await p.see('welcome'); assert.equal(p.$('.in img'), null); });
const real = (ready) => fs.readFileSync(new URL('../www/words.js', import.meta.url), 'utf8').replace('ready: false', 'ready: ' + ready) + fs.readFileSync(new URL('../www/app.js', import.meta.url), 'utf8') + /<script>([\s\S]*?)<\/script>/.exec(shell)[1];
test('the real app asks for its key, will not sell until the wording is in, and shows no demo buttons', async () => {
  const run = async (ready) => { const p = boot(shell, 'window.fetch=(...a)=>window.pretend(...a);' + real(ready)); p.w.pretend = async (u, o) => { assert.equal(o.headers['x-buy-key'], 'abc'); return { json: async () => u.endsWith('check') ? { login: true, price: 45, waiver: true, needs: [], reader: { online: true } } : { price: 45, waiver: { text: 'W', version: '' } } }; }; assert.equal(p.at(), 'setup'); p.type = (id, v) => { p.$('#' + id).value = v; }; p.type('key', 'abc'); p.press('test'); return p; };
  const a = await run(false); await a.see('closed'); const b = await run(true); await b.see('buy'); assert.doesNotMatch(b.text(), /Demo/);
});
test('losing the connection while paying never says "not charged"', async () => {
  const p = boot(shell, 'window.fetch=(...a)=>window.pretend(...a);' + real(true)); p.w.pretend = async (u) => { if (/pay$/.test(u)) throw new Error('offline'); return { json: async () => /check$/.test(u) ? { login: true, price: 45, waiver: true, needs: [], reader: { online: true } } : /order$/.test(u) ? { result: 'pay', how: 'reader', price: 45, ticket: 't' } : { price: 45, waiver: { text: 'W', version: '' } } }; };
  p.$('#key').value = 'abc'; p.press('test'); await p.see('buy'); await details(p); p.press('order'); await p.see('unsure'); assert.match(p.text(), /can.t tell if your card was charged/);
});
test('with a separate reader: declined, reader off, try again, paid', async () => {
  const p = boot(shell, 'window.fetch=(...a)=>window.pretend(...a);' + real(true).replace('  startBuy({\n', '  startBuy({ pollMs: 20,\n')); let next = []; p.w.pretend = async (u) => ({ json: async () => /check$/.test(u) ? { login: true, price: 45, waiver: true, needs: [], reader: { online: true } } : /order$/.test(u) ? { result: 'pay', how: 'reader', price: 45, ticket: 't' } : /(pay|paid)$/.test(u) ? { state: next.shift() } : { price: 45, waiver: { text: 'W', version: '' } } });
  const until = async (re) => { for (let i = 0; i < 100 && !re.test(p.text()); i++) await wait(10); assert.match(p.text(), re); };
  p.$('#key').value = 'abc'; p.press('test'); await p.see('buy'); await details(p); next = ['waiting', 'declined', 'reader_off', 'waiting', 'waiting', 'welcome']; p.press('order'); await until(/through. You haven.t been charged/); p.press('again'); await until(/reader isn.t answering/); p.press('again'); await p.see('welcome');
});
