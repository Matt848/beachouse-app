import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import { DatabaseSync } from 'node:sqlite'; import worker, { handleBuy, handlePhone, tidy } from '../worker.js'; import { pretendMindbody, pretendReader, pretendEnv, pretendSquare, squareEnv } from '../demo/mindbody.js';
console.log = () => {};
function setup(desk = false) {
  const m = pretendMindbody(), reader = desk ? null : pretendReader(), env = pretendEnv(m, reader);
  const raw = (route, body = {}, key = 'demo') => handleBuy(new Request('https://buy.test/api/buy/' + route, { method: 'POST', headers: { 'x-buy-key': key }, body: JSON.stringify(body) }), env);
  return { m, reader, env, raw, ask: async (...a) => (await raw(...a)).json() };
}
const sam = { firstName: 'Sam', lastName: 'New', email: 'Sam@Example.com', agreed: true, waiverVersion: '2026-12-01T00:00:00Z', photo: 'data:image/jpeg;base64,' + 'A'.repeat(2000) };
test('the waiver reads as words, not codes', async () => { const t = setup(), real = t.env.FETCH;
  t.env.FETCH = async (u, o) => String(u).includes('liabilitywaiver') ? new Response(JSON.stringify({ LiabilityWaiver: '<p>&bull; Owner&rsquo;s dog</p><p>38&deg; &#39;ok&#39; &amp;&nbsp;so on &huh;</p>', ModifiedDateTime: 'x' })) : real(u, o);
  assert.equal((await t.ask('price')).waiver.text, "\u2022 Owner\u2019s dog\n38\u00b0 'ok' & so on &huh;"); });
test('price and waiver come from Mindbody', async () => { const t = setup(); const p = await t.ask('price'); assert.equal(p.price, 45); assert.match(p.waiver.text, /word for word/); });
test('new person: profile, waiver, photo, one charge, one sale, entry used, welcome', async () => {
  const t = setup(), o = await t.ask('order', sam), c = t.m.clients.at(-1); assert.equal(o.result, 'pay'); assert.equal(o.photoSaved, true); assert.equal(c.Email, 'sam@example.com'); assert.ok(c.LiabilityRelease); assert.ok(c.PhotoUrl); assert.equal(t.m.sales.length, 0);
  assert.equal((await t.ask('pay', o)).state, 'waiting'); assert.equal(t.reader.list[0].cents, 4500); assert.equal((await t.ask('paid', o)).state, 'waiting'); t.reader.tap('paid'); assert.equal((await t.ask('paid', o)).state, 'welcome');
  assert.equal(t.m.sales.length, 1); assert.deepEqual(t.m.sales[0].Payments, [{ Type: 'Custom', Metadata: { Amount: 45, Id: 99 } }]); assert.deepEqual(t.m.visits, [c.Id]);
  for (const r of ['paid', 'pay', 'cancel']) assert.equal((await t.ask(r, o)).state, 'welcome'); assert.equal(t.m.sales.length, 1); assert.equal(t.reader.list.length, 1); assert.equal(t.reader.asks, 1);
});
test('declined, then another card', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); t.reader.tap('declined'); assert.equal((await t.ask('paid', o)).state, 'declined'); assert.equal(t.m.sales.length, 0); await t.ask('pay', o); t.reader.tap('paid'); assert.equal((await t.ask('paid', o)).state, 'welcome'); assert.equal(t.reader.list.length, 1); assert.equal(t.reader.asks, 2); });
test('pressing pay twice asks for the card once', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); await t.ask('pay', o); assert.equal(t.reader.asks, 1); });
test('paid but Mindbody fails: told they paid, and never charged or recorded again', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); t.reader.tap('paid'); t.m.noSale = true; assert.equal((await t.ask('paid', o)).state, 'paid_see_reception'); t.m.noSale = false; for (const r of ['paid', 'pay']) assert.equal((await t.ask(r, o)).state, 'paid_see_reception'); assert.equal(t.m.sales.length, 0); assert.equal(t.reader.list.length, 1); });
test('the visit not saving does not stop someone who paid', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); t.reader.tap('paid'); t.m.noVisits = true; assert.equal((await t.ask('paid', o)).state, 'welcome'); });
test('cancel stops the payment, unless the card went through at the last second', async () => {
  const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); assert.equal((await t.ask('cancel', o)).state, 'cancelled'); t.reader.tap('paid'); assert.equal((await t.ask('paid', o)).state, 'cancelled'); assert.equal(t.m.sales.length, 0);
  const u = setup(), p = await u.ask('order', sam); await u.ask('pay', p); u.reader.beforeCancel = () => u.reader.tap('paid'); assert.equal((await u.ask('cancel', p)).state, 'welcome'); assert.equal(u.m.sales.length, 1);
});
test('been before: the entry goes on the old profile and nothing on it changes', async () => { const t = setup(), before = JSON.stringify(t.m.clients), o = await t.ask('order', { ...sam, firstName: 'ana', lastName: 'Example', email: 'ANA@example.com' }); assert.equal(o.result, 'pay'); await t.ask('pay', o); t.reader.tap('paid'); await t.ask('paid', o); assert.equal(t.m.sales[0].ClientId, '9001'); assert.equal(JSON.stringify(t.m.clients), before); });
test('someone else’s email: reception, no charge, nothing changed, nothing given away', async () => { const t = setup(), before = JSON.stringify(t.m.clients); assert.deepEqual(await t.ask('order', { ...sam, email: 'ana@example.com' }), { result: 'reception' }); assert.equal(JSON.stringify(t.m.clients), before); });
test('Mindbody down, or wanting more details: reception before any charge', async () => { const t = setup(); t.m.wantsMore = true; assert.equal((await t.ask('order', sam)).result, 'reception'); t.m.down = true; assert.equal((await t.ask('order', sam)).result, 'reception'); assert.equal((await t.raw('price')).status, 502); assert.equal(t.reader.list.length, 0); });
test('bad details, no agreement, made-up tickets and wrong keys get nothing', async () => {
  const t = setup(); assert.equal((await t.ask('order', { ...sam, email: 'nope' })).error, 'bad_input'); assert.equal((await t.ask('order', { ...sam, agreed: 'yes' })).error, 'not_agreed'); assert.equal(t.m.clients.length, 1);
  const o = await t.ask('order', sam); assert.equal((await t.ask('pay', { ticket: o.ticket.slice(0, -1) + (o.ticket.endsWith('0') ? '1' : '0') })).error, 'expired'); assert.equal((await t.ask('pay', {})).error, 'expired');
  assert.equal((await t.raw('price', {}, 'no')).status, 401); t.env.PAY = null; assert.equal((await t.raw('price')).status, 503);
});
test('no photo still works', async () => { const t = setup(), o = await t.ask('order', { ...sam, photo: undefined }); assert.equal(o.result, 'pay'); assert.equal(o.photoSaved, false); });
test('what is stored holds no name, email or photo', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); assert.deepEqual(Object.keys([...t.env.STORE.orders.values()][0]).sort(), ['at', 'cents', 'client', 'id', 'pay_id', 'step']); });
test('reader off: said so, not charged, and trying again works', async () => { const t = setup(), o = await t.ask('order', sam); t.reader.off = true; assert.equal((await t.ask('pay', o)).state, 'reader_off'); t.reader.off = false; assert.equal((await t.ask('pay', o)).state, 'waiting'); assert.equal(t.reader.list.length, 1); });
test('ten answers at once record one sale', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); t.reader.tap('paid'); const all = (await Promise.all(Array.from({ length: 10 }, () => t.ask('paid', o)))).map((r) => r.state); assert.equal(t.m.sales.length, 1); assert.ok(all.includes('welcome')); assert.ok(all.every((s) => ['welcome', 'waiting'].includes(s))); });
test('iPad went flat: a paid order is still recorded, an unpaid one is cancelled', async () => {
  const t = setup(), a = await t.ask('order', sam); await t.ask('pay', a); t.reader.tap('paid'); const b = await t.ask('order', { ...sam, email: 'b@example.com' }); await t.ask('pay', b); await tidy(t.env); assert.equal(t.m.sales.length, 0);
  for (const o of t.env.STORE.orders.values()) o.at -= 600; await tidy(t.env); assert.equal(t.m.sales.length, 1); assert.equal(t.m.visits.length, 0); assert.equal(t.reader.list[1].status, 'cancelled'); await tidy(t.env); assert.equal(t.m.sales.length, 1);
});
test('setup check says what is missing', async () => { const t = setup(); t.m.wantsMore = true; const c = await t.ask('check'); assert.equal(c.login, true); assert.deepEqual(c.needs, ['MobilePhone']); assert.equal(c.reader.online, true); });

// ---------- the real storage, on a real database ----------
function database() { const db = new DatabaseSync(':memory:'); db.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return { prepare: (sql) => ({ bind: (...a) => ({ first: async () => { const r = db.prepare(sql).get(...a); return r ? { ...r } : null; }, all: async () => ({ results: db.prepare(sql).all(...a).map((r) => ({ ...r })) }), run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...a).changes) } }) }) }) }; }

// ---------- a pretend Stripe that follows its documented rules ----------
function stripe() {
  const s = { pi: {}, keys: {}, calls: [], action: null, off: false, timeout: false, charging: false };
  const say = (o, status = 200) => new Response(JSON.stringify(o), { status }), no = (code, status = 400) => say({ error: { code } }, status);
  s.settle = (ok) => { const p = s.pi[s.action.process_payment_intent.payment_intent]; if (ok) p.status = 'succeeded'; s.action.status = ok ? 'succeeded' : 'failed'; s.charging = false; };
  s.fetch = async (url, init) => { const path = url.replace('https://api.stripe.com/v1/', ''), b = Object.fromEntries(new URLSearchParams(init.body || '')); s.calls.push([init.method, path, b, init.headers]);
    let m; if (path === 'payment_intents') { const k = init.headers['Idempotency-Key']; if (!s.keys[k]) { const id = 'pi_' + (Object.keys(s.pi).length + 1); s.pi[id] = { id, amount: b.amount, status: 'requires_payment_method' }; s.keys[k] = id; } return say(s.pi[s.keys[k]]); }
    if ((m = /^payment_intents\/(\w+)\/cancel$/.exec(path))) { if (s.charging || s.pi[m[1]].status === 'succeeded') return no('payment_intent_unexpected_state'); s.pi[m[1]].status = 'canceled'; return say(s.pi[m[1]]); }
    if ((m = /^payment_intents\/(\w+)$/.exec(path))) return say(s.pi[m[1]]);
    if (path === 'terminal/readers/tmr_1') return say({ id: 'tmr_1', label: 'Desk', status: s.off ? 'offline' : 'online', action: s.action });
    if (path.endsWith('/cancel_action')) { if (s.charging) return no('terminal_reader_busy'); s.action = null; return say({}); }
    if (path.endsWith('/process_payment_intent')) { if (s.off) return no('terminal_reader_offline'); if (s.pi[b.payment_intent].status !== 'requires_payment_method') return no('intent_invalid_state'); s.action = { status: 'in_progress', type: 'process_payment_intent', process_payment_intent: { payment_intent: b.payment_intent } }; if (s.timeout) return no('terminal_reader_timeout'); return say({ action: s.action }); }
    return no('not_found', 404); };
  return s;
}
function full() { const t = setup(), s = stripe(); delete t.env.PAY; delete t.env.STORE; Object.assign(t.env, { BUY_DB: database(), STRIPE_KEY: 'made-up', STRIPE_READER_ID: 'tmr_1', STRIPE_FETCH: s.fetch }); return { ...t, s }; }
test('with the Stripe reader and the real storage: declined, same payment again, paid, one sale', async () => {
  const t = full(), o = await t.ask('order', sam); assert.equal((await t.ask('pay', o)).state, 'waiting'); assert.equal((await t.ask('paid', o)).state, 'waiting'); t.s.settle(false); assert.equal((await t.ask('paid', o)).state, 'declined'); assert.equal((await t.ask('pay', o)).state, 'waiting'); t.s.settle(true);
  await Promise.all([1, 2, 3].map(() => t.ask('paid', o))); assert.equal((await t.ask('paid', o)).state, 'welcome'); assert.equal((await t.ask('pay', o)).state, 'welcome'); assert.equal(Object.keys(t.s.pi).length, 1); assert.equal(t.s.pi.pi_1.amount, '4500'); assert.equal(t.m.sales.length, 1);
  const made = t.s.calls.find((c) => c[1] === 'payment_intents')[2]; assert.equal(made.currency, 'aud'); assert.equal(made['allowed_payment_method_types[]'], 'card_present'); assert.doesNotMatch(JSON.stringify(t.s.calls.map((c) => c[2])), /sam/i);
});
test('cancel while the card is being charged waits for the real answer', async () => { const t = full(), o = await t.ask('order', sam); await t.ask('pay', o); t.s.charging = true; assert.equal((await t.ask('cancel', o)).state, 'waiting'); t.s.settle(true); assert.equal((await t.ask('paid', o)).state, 'welcome'); assert.equal(t.m.sales.length, 1); });
test('cancel before a tap clears the reader', async () => { const t = full(), o = await t.ask('order', sam); await t.ask('pay', o); assert.equal((await t.ask('cancel', o)).state, 'cancelled'); assert.equal(t.s.action, null); assert.equal(t.s.pi.pi_1.status, 'canceled'); assert.equal((await t.ask('pay', o)).state, 'cancelled'); });
test('reader offline, and a timeout that still reached the reader', async () => { const t = full(), o = await t.ask('order', sam); t.s.off = true; assert.equal((await t.ask('pay', o)).state, 'reader_off'); t.s.off = false; t.s.timeout = true; assert.equal((await t.ask('pay', o)).state, 'waiting'); assert.equal((await t.ask('check')).reader.label, 'Desk'); });
test('iPad went flat, with the real storage', async () => { const t = full(), o = await t.ask('order', sam); await t.ask('pay', o); t.s.settle(true); await t.env.BUY_DB.prepare('UPDATE orders SET at = at - ?').bind(600).run(); await tidy(t.env); assert.equal(t.m.sales.length, 1); assert.equal((await t.ask('paid', o)).state, 'welcome'); });

// ---------- the desk's own Mindbody reader ----------
test('Mindbody reader: waits for reception, then welcome, with the entry used once and no second sale', async () => {
  const t = setup(true), o = await t.ask('order', sam), id = t.m.clients.at(-1).Id; assert.equal(o.how, 'desk'); assert.equal((await t.ask('pay', o)).state, 'waiting'); assert.equal((await t.ask('paid', o)).state, 'waiting');
  t.m.sell(id); const all = await Promise.all([1, 2, 3, 4].map(() => t.ask('paid', o))); assert.ok(all.some((r) => r.state === 'welcome')); assert.equal((await t.ask('paid', o)).state, 'welcome'); assert.deepEqual(t.m.visits, [id]); assert.equal(t.m.sales.length, 0);
});
test('Mindbody reader: an older entry, another product or another person never counts', async () => {
  const t = setup(true); t.m.sell('9001'); const o = await t.ask('order', { ...sam, firstName: 'Ana', lastName: 'Example', email: 'ana@example.com' }); await t.ask('pay', o); assert.equal((await t.ask('paid', o)).state, 'waiting');
  t.m.sell('9001', 777); await t.ask('order', sam); t.m.sell(); assert.equal((await t.ask('paid', o)).state, 'waiting'); assert.equal(t.m.visits.length, 0); t.m.sell('9001'); assert.equal((await t.ask('paid', o)).state, 'welcome');
});
test('Mindbody reader: a dropped connection keeps waiting, cancel goes back, a sale at the last second still counts', async () => {
  const t = setup(true), o = await t.ask('order', sam); await t.ask('pay', o); t.m.down = true; assert.equal((await t.ask('paid', o)).state, 'waiting'); t.m.down = false; assert.equal((await t.ask('cancel', o)).state, 'cancelled'); t.m.sell(); assert.equal((await t.ask('cancel', o)).state, 'welcome');
});
test('Mindbody reader with the real storage, and walking away leaves nothing waiting', async () => {
  const t = setup(true); delete t.env.STORE; t.env.BUY_DB = database(); const o = await t.ask('order', sam); await t.ask('pay', o); await t.env.BUY_DB.prepare('UPDATE orders SET at = at - ?').bind(1300).run(); await tidy(t.env); assert.equal((await t.env.BUY_DB.prepare('SELECT step FROM orders').bind().first()).step, 'ended');
  const p = await t.ask('order', { ...sam, email: 'x@example.com' }); await t.ask('pay', p); t.m.sell(); assert.equal((await t.ask('paid', p)).state, 'welcome');
});
test('Mindbody reader: a sale rung up the instant the screen says pay still counts', async () => { const t = setup(true), o = await t.ask('order', sam); t.m.sell(); assert.equal((await t.ask('pay', o)).state, 'welcome'); assert.deepEqual(t.m.visits.length, 1); });

// ---------- Square: an iPhone, or an iPad in a Square Stand ----------
function sq(real = false) { const m = pretendMindbody(), s = pretendSquare(), env = squareEnv(m, s); if (real) { delete env.STORE; env.BUY_DB = database(); }
  const raw = (route, body = {}) => handleBuy(new Request('https://buy.test/api/buy/' + route, { method: 'POST', headers: { 'x-buy-key': 'demo' }, body: JSON.stringify(body) }), env); return { m, s, env, ask: async (...a) => (await raw(...a)).json(), raw }; }
for (const real of [false, true]) test('Square' + (real ? ', with the real storage' : '') + ': the link holds the right amount and no personal details, then one sale and welcome', async () => {
  const t = sq(real), o = await t.ask('order', sam); assert.equal(o.how, 'phone'); const g = await t.ask('pay', o), d = JSON.parse(decodeURIComponent(g.open.split('data=')[1]));
  assert.ok(g.open.startsWith('square-commerce-v1://payment/create?data=')); assert.deepEqual(d.amount_money, { amount: '4500', currency_code: 'AUD' }); assert.equal(d.callback_url, 'https://buy.example/'); assert.equal(d.state, g.ref); assert.deepEqual(d.options.supported_tender_types, ['CREDIT_CARD']); assert.doesNotMatch(g.open, /sam|example.com%22%2C%22email/i);
  assert.equal((await t.ask('paid', o)).state, 'waiting'); const b = t.s.tap(g.open); await Promise.all([1, 2, 3].map(() => t.ask('paid', { ...o, txn: b.transaction_id }))); assert.equal((await t.ask('paid', o)).state, 'welcome'); assert.equal((await t.ask('pay', o)).state, 'welcome'); assert.equal((await t.ask('pay', o)).open, undefined); assert.equal(t.m.sales.length, 1); assert.equal(t.m.sales[0].Payments[0].Metadata.Amount, 45); assert.equal(t.m.visits.length, 1);
});
test('Square: no answer came back, so the payment is found by its reference', async () => { const t = sq(), o = await t.ask('order', sam), g = await t.ask('pay', o); t.s.tap(g.open); assert.equal((await t.ask('paid', o)).state, 'welcome'); });
test('Square: cancelled gives a new link, but not if a payment did go through', async () => {
  const t = sq(), o = await t.ask('order', sam), g = await t.ask('pay', o); assert.equal((await t.ask('pay', o)).open, undefined); assert.ok((await t.ask('pay', { ...o, said: 'cancelled' })).open); t.s.tap(g.open); const again = await t.ask('pay', { ...o, said: 'cancelled' }); assert.equal(again.open, undefined); assert.equal(again.state, 'welcome'); assert.equal(t.m.sales.length, 1);
});
test('Square: wrong amount, wrong place, unfinished, older, made-up or already used payments never count', async () => {
  for (const extra of [{ amount_money: { amount: 100, currency: 'AUD' } }, { amount_money: { amount: 4500, currency: 'USD' } }, { location_id: 'OTHER' }, { status: 'FAILED' }, { created_at: '2026-01-01T00:00:00Z' }]) { const t = sq(), o = await t.ask('order', sam), g = await t.ask('pay', o), b = t.s.tap(g.open, extra); assert.equal((await t.ask('paid', { ...o, txn: b.transaction_id })).state, 'waiting', JSON.stringify(extra)); assert.equal(t.m.sales.length, 0); }
  for (const real of [false, true]) { const t = sq(real); t.s.noNote = true; const a = await t.ask('order', sam), b = await t.ask('order', { ...sam, email: 'b@example.com' }), g = await t.ask('pay', a); await t.ask('pay', b); const paid = t.s.tap(g.open);
    assert.equal((await t.ask('paid', { ...a, txn: paid.transaction_id })).state, 'welcome'); assert.equal((await t.ask('paid', { ...b, txn: paid.transaction_id })).state, 'waiting'); assert.equal((await t.ask('paid', { ...b, txn: '../orders?x' })).state, 'waiting'); assert.equal(t.m.sales.length, 1); }
});
test('Square: somebody else’s payment is never taken by reference or amount alone', async () => { const t = sq(), a = await t.ask('order', sam), b = await t.ask('order', { ...sam, email: 'b@example.com' }), g = await t.ask('pay', a); await t.ask('pay', b); t.s.tap(g.open); assert.equal((await t.ask('paid', b)).state, 'waiting'); assert.equal((await t.ask('paid', a)).state, 'welcome'); });
test('Square down: keeps waiting. Paid after walking away: still saved. Never paid: dropped after an hour', async () => {
  const t = sq(), o = await t.ask('order', sam), g = await t.ask('pay', o); t.s.down = true; assert.equal((await t.ask('paid', o)).state, 'waiting'); t.s.down = false; assert.equal((await t.ask('cancel', o)).state, 'cancelled'); t.s.tap(g.open); const row = [...t.env.STORE.orders.values()][0]; row.at -= 600; await tidy(t.env); assert.equal(t.m.sales.length, 1); assert.equal(t.m.visits.length, 0);
  const u = sq(), p = await u.ask('order', sam); await u.ask('pay', p); const r = [...u.env.STORE.orders.values()][0]; r.at -= 600; await tidy(u.env); assert.equal(r.step, 'paying'); r.at -= 3600; await tidy(u.env); assert.equal(r.step, 'ended');
});
test('Square: the setup check, and nothing works with a setting missing', async () => { const t = sq(); assert.deepEqual((await t.ask('check')).reader, { label: 'Beachouse', online: true }); delete t.env.BUY_URL; assert.equal((await t.raw('price')).status, 503); });
test('the one-file version serves the same screens, and nothing else', async () => {
  const { default: w } = await import('../dist/worker.js'); const get = (p) => w.fetch(new Request('https://buy.test' + p), {});
  for (const f of ['index.html', 'style.css', 'app.js', 'words.js']) assert.equal(await (await get('/' + f)).text(), fs.readFileSync(new URL('../www/' + f, import.meta.url), 'utf8')); assert.match(await (await get('/?data=x')).text(), /kiosk/); assert.match(await (await get('/demo')).text(), /no real payment/); assert.equal((await get('/worker.js')).status, 404); assert.equal((await w.fetch(new Request('https://buy.test/api/buy/price', { method: 'POST' }), {})).status, 503);
});
test('works with no SIGN_KEY, and tickets still can’t be made up', async () => { const t = setup(true); delete t.env.SIGN_KEY; const o = await t.ask('order', sam); assert.equal((await t.ask('pay', o)).state, 'waiting'); assert.equal((await t.ask('pay', { ticket: o.ticket.slice(0, -2) + 'zz' })).error, 'expired'); });

// ---------- paid through Mindbody: on their phone, or with a typed card ----------
const good = { number: '4242 4242 4242 4242', expiry: '12/34', cvv: '123', name: 'Sam New' };
async function web(real = false) { const t = setup(true); if (real) { delete t.env.STORE; t.env.BUY_DB = database(); } t.env.RETRY_MS = 1; const o = await t.ask('order', sam); await t.ask('pay', o);
  const phone = (path, body) => handlePhone(new Request('https://buy.test' + path, body ? { method: 'POST', body: JSON.stringify(body) } : {}), t.env); return { ...t, o, id: t.m.clients.at(-1).Id, code: o.link.split('o=')[1], phone, page: async (p) => (await phone(p)).text() }; }
for (const real of [false, true]) test('phone' + (real ? ', with the real storage' : '') + ': scan, Apple Pay on Mindbody\u2019s page, back, and the desk says welcome once', async () => {
  const t = await web(real), page = await t.page(t.o.link); assert.match(page, /\$45/); assert.match(page, /Pay with Apple Pay/); assert.doesNotMatch(page, /sam/i); assert.ok(t.o.link.length < 100);
  const g = await (await t.phone('/pay/start', { o: t.code, method: 'apple' })).json(); assert.equal(g.go, 'https://pay.mindbody.example/7'); assert.equal(t.m.started.Payments[0].Amount, 45); assert.equal(t.m.started.ClientId, t.id); assert.equal(t.m.started.PaymentAuthenticationCallbackUrl, 'https://buy.test/pay/return?o=' + t.code.replace('~', '~'));
  assert.equal((await t.ask('paid', t.o)).state, 'waiting'); t.m.slow = 3; assert.match(await t.page('/pay/return?o=' + t.code + '&paymentAccessToken=good'), /You.ve paid/); assert.equal((await t.ask('paid', t.o)).state, 'welcome'); assert.deepEqual(t.m.visits, [t.id]); assert.equal(t.m.services[t.id].length, 1);
  assert.match(await t.page('/pay/return?o=' + t.code + '&paymentAccessToken=good'), /You.ve paid/); assert.match(await t.page(t.o.link), /You.ve paid/); assert.equal((await (await t.phone('/pay/start', { o: t.code, method: 'apple' })).json()).state, 'paid'); assert.equal(t.m.services[t.id].length, 1);
});
test('phone: Google Pay, wallets switched off, and Mindbody down', async () => { const t = await web(), go = async (m) => (await t.phone('/pay/start', { o: t.code, method: m })).json(); assert.equal((await go('google')).go, 'https://pay.mindbody.example/8'); t.m.noWallets = true; assert.equal((await go('apple')).state, 'off'); t.m.down = true; assert.equal((await go('apple')).state, 'down'); });
test('phone: came back without paying, or with an answer Mindbody doesn\u2019t accept', async () => { const t = await web(); assert.match(await t.page('/pay/return?o=' + t.code), /didn.t finish[\s\S]*Try again/); const p = await t.page('/pay/return?o=' + t.code + '&paymentAccessToken=bad'); assert.match(p, /Don.t pay again until/); assert.doesNotMatch(p, /haven.t been charged/); assert.equal((await t.ask('paid', t.o)).state, 'waiting'); });
test('phone: made-up, changed or old codes get nothing, and a phone\u2019s code never works at the desk', async () => {
  const t = await web(); for (const c of ['', 'x', t.code.slice(0, -1) + (t.code.endsWith('0') ? '1' : '0'), t.code + ".'-alert(1)-'", t.o.ticket]) { assert.match(await t.page('/pay?o=' + encodeURIComponent(c)), /run out/); assert.equal((await t.phone('/pay/start', { o: c, method: 'apple' })).status, 400); }
  assert.equal((await t.ask('paid', { ticket: t.code })).error, 'expired'); assert.equal((await t.phone('/pay/start', { o: t.code, method: 'card' })).status, 400); const now = Date.now; Date.now = () => now() + 21 * 60000; try { assert.match(await t.page(t.o.link), /run out/); assert.match(await t.page('/pay/return?o=' + t.code + '&paymentAccessToken=good'), /You.ve paid/); } finally { Date.now = now; }
});
for (const real of [false, true]) test('typed card' + (real ? ', with the real storage' : '') + ': one charge however often it\u2019s pressed, then welcome, and nothing about the card is kept', async () => {
  const t = await web(real), all = await Promise.all([1, 2, 3].map(() => t.ask('card', { ...t.o, ...good }))); assert.ok(all.some((r) => r.state === 'welcome')); assert.equal(t.m.charges, 1); assert.equal((await t.ask('card', { ...t.o, ...good })).state, 'welcome'); assert.equal(t.m.charges, 1); const p = t.m.sales[0].Payments[0]; assert.equal(p.Type, 'CreditCard'); assert.equal(p.Metadata.Amount, 45); assert.equal(p.Metadata.ExpYear, '2034'); assert.equal(p.Metadata.SaveInfo, false); assert.deepEqual(t.m.visits, [t.id]);
  const kept = real ? await t.env.BUY_DB.prepare('SELECT * FROM orders').bind().first() : [...t.env.STORE.orders.values()][0]; assert.doesNotMatch(JSON.stringify(kept), /4242|"123"|Sam/);
});
test('typed card: declined, then another card works', async () => { const t = await web(); assert.equal((await t.ask('card', { ...t.o, ...good, number: '4000000000000002' })).state, 'declined'); assert.equal((await t.ask('card', { ...t.o, ...good })).state, 'welcome'); assert.equal(t.m.visits.length, 1); });
test('typed card: wrong details are never sent to Mindbody', async () => { const t = await web(); for (const bad of [{ number: '4242424242424241' }, { number: '42' }, { expiry: '13/34' }, { expiry: '01/20' }, { expiry: '' }, { cvv: '1' }, { name: ' ' }]) assert.equal((await t.ask('card', { ...t.o, ...good, ...bad })).error, 'bad_card', JSON.stringify(bad)); assert.equal(t.m.charges, undefined); });
test('typed card: no answer from Mindbody is never called "not charged", and it can\u2019t be charged again', async () => { const t = await web(); t.m.lostSale = true; assert.equal((await t.ask('card', { ...t.o, ...good })).state, 'unsure'); t.m.lostSale = false; assert.notEqual((await t.ask('card', { ...t.o, ...good })).state, 'welcome'); assert.equal(t.m.charges, 1); const u = await web(); u.m.lostSale = 'sold'; assert.equal((await u.ask('card', { ...u.o, ...good })).state, 'welcome'); });
test('typed card: not charged if they already paid on their phone', async () => { const t = await web(); t.m.sell(t.id); assert.equal((await t.ask('card', { ...t.o, ...good })).state, 'welcome'); assert.equal(t.m.charges, undefined); });
test('a card number never reaches a log', async () => { const seen = [], was = console.log; console.log = (...a) => seen.push(a.join(' ')); try { const t = await web(); await t.ask('card', { ...t.o, ...good, number: '4000000000000002' }); t.m.lostSale = true; await t.ask('card', { ...t.o, ...good }); } finally { console.log = was; } assert.ok(seen.length); assert.doesNotMatch(seen.join(), /4242|4000000/); });
test('desk: left alone for 5 minutes still counts a payment, and a finished one says cancelled, not paid', async () => { const t = await web(true), back = (n) => t.env.BUY_DB.prepare('UPDATE orders SET at = at - ?').bind(n).run(); await back(400); await tidy(t.env); assert.equal((await t.ask('paid', t.o)).state, 'waiting'); await back(1000); await tidy(t.env); assert.equal((await t.ask('paid', t.o)).state, 'cancelled'); });
test('the owners\u2019 demo: a phone\u2019s press is seen by the iPad, without any Mindbody keys', async () => { const env = { BUY_DB: database() }, c = 'ab'.repeat(16), get = (p, m = 'GET') => worker.fetch(new Request('https://buy.test' + p, { method: m }), env); assert.equal((await (await get('/demo/seen?o=' + c)).json()).paid, false); assert.match(await (await get('/demo/pay?o=' + c)).text(), /no real payment/); assert.equal((await (await get('/demo/start?o=' + c, 'POST')).json()).go, '/demo/paid?o=' + c); assert.equal((await (await get('/demo/seen?o=' + c)).json()).paid, true); assert.equal((await get('/demo/pay?o=nope')).status, 404); assert.match(await (await get('/pay?o=x')).text(), /run out/); });
