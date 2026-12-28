// Drives the built demo page the way a person would, button by button. Needs jsdom: JSDOM_DIR=/folder/with/node_modules
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import { createRequire } from 'node:module'; import { webcrypto } from 'node:crypto';
const { JSDOM } = createRequire((process.env.JSDOM_DIR || process.cwd()) + '/')('jsdom');
const page = fs.readFileSync(new URL('../demo/index.html', import.meta.url), 'utf8'), shell = fs.readFileSync(new URL('../www/index.html', import.meta.url), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function boot(html, script, { camera = false, url = 'https://buy.test/', keep = {}, pre = () => {} } = {}) {
  const w = new JSDOM(html.replace(/<script[\s\S]*?<\/script>/g, ''), { runScripts: 'outside-only', url, pretendToBeVisual: true }).window, log = { on: 0, off: 0 };
  Object.assign(w, { Request, Response, URL, URLSearchParams, TextEncoder }); Object.defineProperty(w, 'crypto', { value: webcrypto });
  w.console.log = () => {}; w.Element.prototype.scrollIntoView = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {}, set: () => true }); w.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,' + 'B'.repeat(4000);
  Object.defineProperty(w.HTMLMediaElement.prototype, 'srcObject', { set() {}, get() { return null; } }); Object.defineProperty(w.HTMLVideoElement.prototype, 'videoWidth', { get: () => 1280 }); Object.defineProperty(w.HTMLVideoElement.prototype, 'videoHeight', { get: () => 720 });
  w.navigator.mediaDevices = { getUserMedia: async () => { if (!camera) throw new Error('no'); log.on++; return { getTracks: () => [{ stop: () => log.off++ }] }; } };
  for (const k in keep) w.localStorage.setItem(k, keep[k]);
  pre(w); w.eval(script); const $ = (q) => w.document.querySelector(q);
  const p = { w, log, $, at: () => $('.screen')?.dataset.screen, text: () => $('#kiosk').textContent,
    see: async (name) => { for (let i = 0; i < 100 && p.at() !== name; i++) await wait(10); assert.equal(p.at(), name, p.text()); },
    press: (act) => { const b = $(`[data-do="${act}"]`); assert.ok(b, 'no button ' + act + ' on ' + p.at()); assert.ok(!b.disabled, act + ' is off'); b.click(); },
    off: (act) => $(`[data-do="${act}"]`).disabled,
    type: (id, v) => { const i = $('#' + id); i.value = v; i.dispatchEvent(new w.Event('input', { bubbles: true })); },
  };
  return p;
}
const demo = async (o) => { const p = boot(page, '(()=>' + /<script type="module">([\s\S]*?)<\/script>/.exec(page)[1] + ')()', o); await p.see('buy'); return p; };
const until = async (p, re) => { for (let i = 0; i < 200 && !re.test(p.text()); i++) await wait(10); assert.match(p.text(), re); };
const tap = async (p) => { p.press('openpay'); p.$('#sqTap').click(); };
const tick = (p) => { const t = p.$('#agreed'); t.checked = true; t.dispatchEvent(new p.w.Event('input', { bubbles: true })); };
async function details(p, [a, b, c] = ['Sam', 'New', 'sam@example.com']) { p.press('start'); assert.equal(p.at(), 'details'); assert.ok(p.off('photo')); p.type('firstName', a); p.type('lastName', b); p.type('email', c); assert.ok(p.off('photo')); tick(p); p.press('photo'); await p.see('photo'); await wait(20); }
test('Matt\u2019s steps: $45, Buy now, name and email, photo, pay, welcome', async () => {
  const p = await demo({ camera: true }); assert.match(p.text(), /Single entry\$45/); assert.doesNotMatch(p.text(), /day pass/i); await details(p); assert.equal(p.log.on, 1); p.press('snap'); assert.equal(p.log.off, 1); await p.see('photo'); p.press('camera'); await wait(20); p.press('snap'); await p.see('photo'); p.press('order'); await p.see('pay'); assert.match(p.text(), /Pay \$45/); assert.equal(p.$('#kiosk input'), null); p.press('openpay'); assert.ok(p.$('#square.open')); await wait(600); assert.equal(p.at(), 'pay'); assert.match(p.text(), /Finish paying in Square/);
  p.$('#sqTap').click(); assert.ok(!p.$('#square.open')); await p.see('welcome'); assert.match(p.text(), /Welcome to Beachouse, Sam.*You may enter\./); assert.equal(p.log.on, p.log.off);
});
test('no camera: a made-up photo in the demo', async () => { const p = await demo(); await details(p); assert.match(p.text(), /camera isn.t available/); p.press('madeup'); p.press('order'); await p.see('pay'); });
test('cancel goes back to the start and wipes everything', async () => { const p = await demo(); await details(p); p.press('madeup'); p.press('order'); await p.see('pay'); p.press('stop'); await p.see('buy'); p.press('start'); assert.equal(p.$('#email').value, ''); });
test('read the waiver and come back without losing anything', async () => { const p = await demo(); p.press('start'); p.type('firstName', 'Sam'); p.press('read'); assert.match(p.text(), /word for word/); p.press('back'); assert.equal(p.$('#firstName').value, 'Sam'); });
test('the three people to try', async () => { await Promise.all([0, 1, 2].map(async (i) => { const p = await demo(); p.$(`[data-i="${i}"]`).click(); await p.see('details'); await wait(40); assert.equal(p.at(), 'details'); p.press('photo'); await p.see('photo'); await wait(20); p.press('madeup'); p.press('order'); await p.see('pay'); await tap(p); await p.see('welcome'); })); });
test('real app: an email that several people share asks for the right name, before the photo', async () => {
  const p = boot(shell, 'window.fetch=(...a)=>window.pretend(...a);' + real(true), { camera: true, keep: { beachouse_buy_key: 'abc' }, pre: (w) => { w.pretend = async (u) => ({ json: async () => /who$/.test(u) ? { error: 'other_name' } : { price: 45, waiver: { text: 'W', version: '' } } }); } });
  await p.see('buy'); p.press('start'); p.type('firstName', 'Zoe'); p.type('lastName', 'Other'); p.type('email', 'fam@example.com'); tick(p); p.press('photo'); await until(p, /More than one person uses that email/); assert.equal(p.$('#email').value, 'fam@example.com'); assert.equal(p.log.on, 0);
});
test('real app: glasses have to come off, and after three tries they can carry on', async () => {
  const p = boot(shell, 'window.fetch=(...a)=>window.pretend(...a);' + real(true), { camera: true }), sent = []; let rule = 'Please take off your glasses and try again.';
  p.w.pretend = async (u, o) => ({ json: async () => /check$/.test(u) ? { login: true, price: 45, waiver: true, needs: [], reader: { online: true } } : /who$/.test(u) ? { ok: true } : /photo$/.test(u) ? (sent.push(JSON.parse(o.body)), rule ? { ok: false, reason: rule } : { ok: true }) : { price: 45, waiver: { text: 'W', version: '' } } });
  p.$('#key').value = 'abc'; p.press('test'); await p.see('buy'); await details(p); assert.match(p.text(), /No glasses or hat/);
  for (let i = 1; i <= 3; i++) { p.press('snap'); await until(p, /take off your glasses/); assert.equal(!!p.$('[data-do="order"]'), i === 3); p.press('camera'); await wait(20); assert.doesNotMatch(p.text(), /take off your glasses/); }
  rule = ''; p.press('snap'); await p.see('photo'); await until(p, /Next/); assert.equal(sent.length, 4); assert.ok(sent[0].photo.length > 1000); assert.equal(p.log.on, p.log.off);
});
test('typed text is never read as page code', async () => { const p = await demo(); await details(p, ['<img src=x>Sam', 'N', 'x@example.com']); p.press('madeup'); p.press('order'); await p.see('pay'); await tap(p); await p.see('welcome'); assert.equal(p.$('.in img'), null); });
test('cancelled in Square: not charged, then paid on the second go', async () => { const p = await demo(); await details(p); p.press('madeup'); p.press('order'); await p.see('pay'); p.press('openpay'); p.$('#sqStop').click(); await until(p, /cancelled. You haven.t been charged/); await tap(p); await p.see('welcome'); });
const real = (ready) => fs.readFileSync(new URL('../www/words.js', import.meta.url), 'utf8').replace('ready: true', 'ready: ' + ready) + fs.readFileSync(new URL('../www/app.js', import.meta.url), 'utf8') + /<script>([\s\S]*?)<\/script>/.exec(shell)[1];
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
  p.$('#key').value = 'abc'; p.press('test'); await p.see('buy'); await details(p); next = ['waiting', 'declined', 'reader_off', 'waiting', 'waiting', 'welcome']; p.press('order'); await until(p, /through. You haven.t been charged/); p.press('again'); await until(p, /reader isn.t answering/); p.press('again'); await p.see('welcome');
});

// ---------- coming back from Square's app: a fresh page load, with Square's answer in the address ----------
const KEPT = { beachouse_buy_key: 'abc', beachouse_buy_paying: JSON.stringify({ ticket: 't', ref: 'BH-1', firstName: 'Sam', price: 45, at: Date.now() }) };
function returned(data, reply, kept = KEPT) {
  const sent = [], p = boot(shell, real(true).replace('  startBuy({\n', '  startBuy({ pollMs: 10, deskPollMs: 10, openPay: (l) => { window.wentTo = l; },\n'), { keep: kept, url: 'https://buy.test/' + (data ? '?data=' + encodeURIComponent(JSON.stringify(data)) : ''),
    pre: (w) => { w.fetch = async (u, o) => { const route = u.split('/').at(-1), b = JSON.parse(o.body); if (route !== 'price') sent.push([route, b]); return { json: async () => route === 'price' ? { price: 45, waiver: { text: 'W', version: '' } } : reply(route, b, sent.length) }; }; } });
  assert.equal(p.w.location.search, ''); return { p, sent };
}
const kept = (p) => p.w.localStorage.getItem('beachouse_buy_paying');
test('back from Square, paid: its number is checked, then welcome, and nothing is left on the phone', async () => {
  const { p, sent } = returned({ status: 'ok', transaction_id: 'SQ1', state: 'BH-1' }, (r, b, n) => ({ state: n < 3 ? 'waiting' : 'welcome' })); await p.see('welcome'); assert.match(p.text(), /Beachouse, Sam/); assert.deepEqual(sent[0], ['paid', { ticket: 't', txn: 'SQ1' }]); await wait(20); assert.equal(kept(p), null); p.w.close();
});
test('back from Square, cancelled: says not charged and gives a new link', async () => {
  const { p, sent } = returned({ status: 'error', error_code: 'payment_canceled', state: 'BH-1' }, () => ({ state: 'waiting', open: 'square-commerce-v1://two', ref: 'BH-1' })); await until(p, /cancelled. You haven.t been charged/); assert.deepEqual(sent[0], ['pay', { ticket: 't', said: 'cancelled' }]); p.press('openpay'); assert.equal(p.w.wentTo, 'square-commerce-v1://two'); p.w.close();
});
test('Square says paid but it can’t be found: reception, and never "not charged"', async () => { const { p } = returned({ status: 'ok', state: 'BH-1' }, () => ({ state: 'waiting' })); await p.see('unsure'); assert.match(p.text(), /can.t tell/); p.w.close(); });
test('an answer for somebody else, an unfinished payment or a plain reload never offers a second payment', async () => {
  for (const d of [{ status: 'error', error_code: 'payment_canceled', state: 'BH-OLD' }, { status: 'ok', transaction_id: 'SQOLD', state: 'BH-OLD' }, { status: 'error', error_code: 'could_not_perform', state: 'BH-1' }, null]) { const { p, sent } = returned(d, () => ({ state: 'waiting' })); await wait(60); assert.equal(p.at(), 'pay'); assert.match(p.text(), /Finish paying in Square/); assert.equal(p.$('[data-do="openpay"]'), null); assert.ok(sent.every(([r, b]) => r === 'paid' && !b.txn)); p.w.close(); }
});
test('an old payment left on the phone is dropped', async () => { const { p } = returned(null, () => ({}), { ...KEPT, beachouse_buy_paying: JSON.stringify({ ticket: 't', ref: 'BH-1', firstName: 'Sam', price: 45, at: Date.now() - 3600000 }) }); await p.see('buy'); assert.equal(kept(p), null); p.w.close(); });
// ---------- the owners' demo, and paying through Mindbody ----------
const liveHtml = fs.readFileSync(new URL('../demo/live.html', import.meta.url), 'utf8');
const live = async () => { const net = { paid: false, asked: [] }, p = boot(liveHtml, '(()=>' + /<script type="module">([\s\S]*?)<\/script>/.exec(liveHtml)[1].replace('deskPollMs: 1500', 'deskPollMs: 20') + ')()', { camera: true, pre: (w) => { w.fetch = async (u) => { net.asked.push(u); assert.match(u, /^\/demo\/seen\?o=[0-9a-f]{32}$/); return { json: async () => ({ paid: net.paid }) }; }; } }); await p.see('buy'); await details(p); assert.equal(p.$('[data-do="madeup"]'), null); p.press('snap'); await p.see('photo'); p.press('order'); await p.see('pay'); return { p, net }; };
const jsQR = (() => { try { return createRequire((process.env.QR_DIR || '/home/user/qrlib') + '/')('jsqr'); } catch { return null; } })();
test('the owners\u2019 demo: scan with a phone, pay there, and the iPad says welcome', async () => {
  const { p, net } = await live(); assert.match(p.text(), /Scan this with your phone/); assert.doesNotMatch(p.text(), /reception/i); const box = p.$('.scan svg'); assert.ok(box);
  if (jsQR) { const n = Number(box.getAttribute('viewBox').split(' ')[2]), k = 6, w = (n + 8) * k, d = new Uint8ClampedArray(w * w * 4).fill(255); for (const [, x, y] of box.innerHTML.matchAll(/M(\d+) (\d+)h1/g)) for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) { const i = (((+y + 4) * k + a) * w + (+x + 4) * k + b) * 4; d[i] = d[i + 1] = d[i + 2] = 0; } assert.match(jsQR(d, w, w).data, /^https:\/\/buy\.test\/demo\/pay\?o=[0-9a-f]{32}$/); }
  await wait(80); assert.equal(p.at(), 'pay'); net.paid = true; await p.see('welcome'); assert.match(p.text(), /Beachouse, Sam/); p.w.close();
});
test('the owners\u2019 demo: typing a card uses a made-up one that can\u2019t be changed, then welcome', async () => { const { p } = await live(); p.press('typecard'); assert.equal(p.at(), 'card'); assert.ok(p.$('#number').readOnly); assert.equal(p.$('#cardName').value, 'Sam New'); p.press('topay'); assert.equal(p.at(), 'pay'); p.press('typecard'); p.press('charge'); await p.see('welcome'); p.w.close(); });
test('the owners\u2019 demo: the pretend button and cancel both work', async () => { const a = (await live()).p; a.press('tap'); await a.see('welcome'); a.w.close(); const b = (await live()).p; b.press('typecard'); b.press('topay'); b.press('stop'); await b.see('buy'); b.w.close(); });
test('real app, typed card: tidy numbers, declined says so, another card works, and the number is wiped', async () => {
  const cards = [], qr = fs.readFileSync(new URL('../www/qr.js', import.meta.url), 'utf8'), p = boot(shell, qr + 'window.fetch=(...a)=>window.pretend(...a);' + real(true).replace('  startBuy({\n', '  startBuy({ deskPollMs: 15,\n')); let next = ['declined', 'welcome'];
  p.w.pretend = async (u, o) => ({ json: async () => /check$/.test(u) ? { login: true, price: 45, waiver: true, needs: [], reader: { online: true } } : /order$/.test(u) ? { result: 'pay', how: 'desk', price: 45, ticket: 't', link: '/pay?o=abc' } : /card$/.test(u) ? (cards.push(JSON.parse(o.body)), { state: next.shift() }) : /(pay|paid)$/.test(u) ? { state: 'waiting' } : { price: 45, waiver: { text: 'W', version: '' } } });
  p.$('#key').value = 'abc'; p.press('test'); await p.see('buy'); await details(p); p.press('order'); await p.see('pay'); assert.ok(p.$('.scan svg')); assert.doesNotMatch(p.text(), /Demo/); await wait(20); p.press('typecard'); assert.ok(p.off('charge'));
  const fill = () => { p.type('number', '4242424242424242'); p.type('expiry', '1234'); p.type('cvv', '123'); }; fill(); assert.equal(p.$('#number').value, '4242 4242 4242 4242'); assert.equal(p.$('#expiry').value, '12/34'); assert.ok(!p.off('charge')); await wait(60); assert.equal(p.$('#cvv').value, '123');
  p.press('charge'); await until(p, /declined. You haven.t been charged/); assert.equal(p.$('#number').value, ''); assert.deepEqual(cards[0], { ticket: 't', number: '4242 4242 4242 4242', expiry: '12/34', cvv: '123', name: 'Sam New' }); fill(); p.press('charge'); await p.see('welcome'); p.w.close();
});
