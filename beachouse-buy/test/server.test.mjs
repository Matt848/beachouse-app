import test from 'node:test'; import assert from 'node:assert/strict';
import { handleBuy } from '../worker.js'; import { pretendMindbody, pretendReader, pretendEnv } from '../demo/mindbody.js';
console.log = () => {};
function setup() {
  const m = pretendMindbody(), reader = pretendReader(), env = pretendEnv(m, reader);
  const raw = (route, body = {}, key = 'demo') => handleBuy(new Request('https://buy.test/api/buy/' + route, { method: 'POST', headers: { 'x-buy-key': key }, body: JSON.stringify(body) }), env);
  return { m, reader, env, raw, ask: async (...a) => (await raw(...a)).json() };
}
const sam = { firstName: 'Sam', lastName: 'New', email: 'Sam@Example.com', agreed: true, waiverVersion: '2026-12-01T00:00:00Z', photo: 'data:image/jpeg;base64,' + 'A'.repeat(2000) };
test('price and waiver come from Mindbody', async () => { const t = setup(); const p = await t.ask('price'); assert.equal(p.price, 45); assert.match(p.waiver.text, /word for word/); });
test('new person: profile, waiver, photo, one charge, one sale, entry used, welcome', async () => {
  const t = setup(), o = await t.ask('order', sam), c = t.m.clients.at(-1); assert.equal(o.result, 'pay'); assert.equal(o.photoSaved, true); assert.equal(c.Email, 'sam@example.com'); assert.ok(c.LiabilityRelease); assert.ok(c.PhotoUrl); assert.equal(t.m.sales.length, 0);
  assert.equal((await t.ask('pay', o)).state, 'waiting'); assert.equal(t.reader.list[0].cents, 4500); assert.equal((await t.ask('paid', o)).state, 'waiting'); t.reader.tap('paid'); assert.equal((await t.ask('paid', o)).state, 'welcome');
  assert.equal(t.m.sales.length, 1); assert.deepEqual(t.m.sales[0].Payments, [{ Type: 'Custom', Metadata: { Amount: 45, Id: 99 } }]); assert.deepEqual(t.m.visits, [c.Id]);
  for (const r of ['paid', 'pay', 'cancel']) assert.equal((await t.ask(r, o)).state, 'welcome'); assert.equal(t.m.sales.length, 1); assert.equal(t.reader.list.length, 1);
});
test('declined, then another card', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); t.reader.tap('declined'); assert.equal((await t.ask('paid', o)).state, 'declined'); assert.equal(t.m.sales.length, 0); await t.ask('pay', o); t.reader.tap('paid'); assert.equal((await t.ask('paid', o)).state, 'welcome'); assert.equal(t.reader.list.length, 2); });
test('pressing pay twice asks for the card once', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); await t.ask('pay', o); assert.equal(t.reader.list.length, 1); });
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
test('what is stored holds no name, email or photo', async () => { const t = setup(), o = await t.ask('order', sam); await t.ask('pay', o); assert.doesNotMatch([...t.env.BUY_KV.m.values()].join(), /sam|new|AAAA/i); });
