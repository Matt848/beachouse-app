// Tests the server against a pretend Mindbody. Everyone here is made up.  Run: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// Loaded as text so it works on any Node version without changing how the worker file is written
const code = readFileSync(new URL('../checkin-worker.js', import.meta.url), 'utf8');
const { default: worker, membershipAnswer, planType, sydneyToday, ageOn } = await import('data:text/javascript,' + encodeURIComponent(code));

const T = '2026-12-23', GYM = 'Beachouse Gym | 3 Month Minimum';
const ask = (client, services = [], contracts = []) => membershipAnswer({ FirstName: 'Ana', AccountBalance: 0, ...client }, services, contracts, T);
const weekly = (o = {}) => ({ ContractName: GYM, StartDate: '2026-11-01T00:00:00', EndDate: '2027-11-01T00:00:00', AutopayStatus: 'Active', ...o });
const pass = (o = {}) => ({ Name: 'Beachouse Gym | 7 Day Pass', ActiveDate: '2026-12-20T00:00:00', ExpirationDate: '2026-12-27T00:00:00', Remaining: 1, ...o });

test('which plans count for the gym', () => {
  for (const n of ['Beachouse Gym | 12 Month | Paid Upfront', 'Beachouse Gym | Free Membership', 'Beachouse Gym | PT Rent', 'MISS BAKERS 7 DAY PASS', 'PT CLIENT', 'DUAL ONLY | Gym Access | 1 Day – do not sell',
    'Beachouse x 38° | Gym + Bathhouse | Single Session', 'Beachouse Gym x 38° The Bathhouse | 12 Month | Paid Upfront', '6 Month Min | Billed Weekly | $59', 'Week Pass | Gym + Bathhouse']) assert.equal(planType(n), 'gym', n);
  for (const n of ['38° Bathhouse | Mid-Week Session | 90 Min', '38° Bathhouse | Gym Members Pass', 'Beachouse Member | 38° Bathhouse | 90 Min | $30 (Framework - not live)', 'Beachouse x 38° | Dual Pass | Guest Fee', 'Beachouse x 38° | Dual Pass Guest | Comp',
    'BATHHOUSE ONLY | 6 MONTH MINIMUM', 'Massage | Deep Tension 60', 'Solo Infrared Sauna (No Bathhouse)', 'Contract Set-Up Fee | $50', 'Membership Cancellation – Payout', 'Slow house | Communal access only | 12 Months']) assert.equal(planType(n), 'other', n);
  assert.equal(planType('Summer Special'), 'unknown');
});
test('active: weekly, pass, last day of a pass', () => {
  assert.equal(ask({}, [], [weekly()]).reason, 'active');
  assert.equal(ask({}, [pass()]).ok, true);
  assert.equal(ask({}, [pass({ ExpirationDate: '2026-12-23T00:00:00' })]).reason, 'active');
  assert.equal(ask({}, [], [weekly({ TerminationDate: '2026-12-30T00:00:00' })]).reason, 'active');   // cancelled, still paid up
});
test('suspended', () => {
  assert.equal(ask({}, [], [weekly({ AutopayStatus: 'Suspended' })]).reason, 'suspended');
  assert.equal(ask({ Status: 'Suspended' }, [], [weekly()]).reason, 'suspended');
  assert.equal(ask({ AccountBalance: -10 }, [], [weekly({ AutopayStatus: 'Suspended' })]).reason, 'suspended');
});
test('money owing or a failed payment', () => {
  assert.equal(ask({ AccountBalance: -5 }, [], [weekly()]).reason, 'owing');
  assert.equal(ask({ Status: 'Declined' }, [], [weekly()]).reason, 'owing');
});
test('starts later', () => {
  const a = ask({}, [pass({ ActiveDate: '2026-12-27T00:00:00', ExpirationDate: '2027-01-03T00:00:00' })]);
  assert.deepEqual([a.reason, a.startsOn, a.ok], ['not_started', '2026-12-27', false]);
  assert.equal(ask({}, [pass({ ActiveDate: '2027-01-05' , ExpirationDate: '2027-01-12' }), pass()]).reason, 'active');
});
test('ended, never a member, 38 only, used up', () => {
  assert.equal(ask({}, [pass({ ExpirationDate: '2026-12-22T00:00:00' })]).reason, 'no_membership');
  assert.equal(ask({}, [], [weekly({ TerminationDate: '2026-12-01T00:00:00' })]).reason, 'no_membership');
  assert.equal(ask({}, [{ Name: 'Beachouse Gym | Single Entry', ActiveDate: T, ExpirationDate: '2026-12-24', Remaining: 0 }]).reason, 'no_membership');
  assert.equal(ask({ Status: 'Non-Member' }).reason, 'not_member');
  assert.equal(ask({}, [{ Name: '38° Bathhouse | Mid-Week Session | 90 Min', ExpirationDate: '2027-02-01', Remaining: 5 }]).reason, 'not_member');
  assert.equal(ask({}, [{ Name: 'Summer Special', ExpirationDate: '2027-02-01', Remaining: 5 }]).reason, 'check_plan');
});
test('Sydney dates and ages', () => {
  assert.equal(sydneyToday(new Date('2026-12-22T14:00:00Z')), '2026-12-23');
  assert.equal(ageOn('2008-12-24', T), 17); assert.equal(ageOn('2008-12-23', T), 18); assert.equal(ageOn(null, T), null);
});

// ---------- whole server, with a pretend Mindbody and a pretend KV ----------
function world() {
  const kv = new Map(), calls = []; let down = false;
  const people = { 101: { Id: '101', FirstName: 'Ana', LastName: 'Test', PhotoUrl: 'https://photos.example/101.jpg', AccountBalance: 0, BirthDate: '1990-01-01T00:00:00', Email: 'ana@example.com' },
    102: { Id: '102', FirstName: 'Teen', LastName: 'Test', AccountBalance: 0, BirthDate: '2012-01-01T00:00:00' }, 103: { Id: '103', FirstName: 'Nopic', LastName: 'Test', AccountBalance: 0 } };
  globalThis.fetch = async (u) => {
    u = new URL(String(u)); calls.push(u.pathname + u.search);
    if (u.host === 'photos.example') return new Response('JPEG', { headers: { 'content-type': 'image/jpeg' } });
    if (u.pathname.endsWith('/usertoken/issue')) return Response.json({ AccessToken: 'tok' });
    if (down) return new Response('down', { status: 500 });
    if (u.pathname.endsWith('/client/clients')) { const ids = u.searchParams.getAll('request.clientIds'); if (ids.length > 20) return new Response('too many ids', { status: 400 }); return Response.json({ Clients: ids.length ? ids.map(i => people[i]).filter(Boolean) : Object.values(people) }); }
    if (u.pathname.endsWith('/client/clientservices')) return Response.json({ ClientServices: [] });
    if (u.pathname.endsWith('/client/clientcontracts')) return Response.json({ Contracts: [{ ContractName: GYM, StartDate: '2020-01-01T00:00:00', AutopayStatus: 'Active' }] });
    throw new Error('unexpected ' + u);
  };
  const env = { MB_API_KEY: 'x', MB_STAFF_USERNAME: 'x', MB_STAFF_PASSWORD: 'x', KIOSK_KEY: 'ipad-key', OPTIN_KEY: 'app-key', KIOSK_KV: {
    get: async k => (kv.get(k) || {}).v || null, put: async (k, v, o = {}) => { kv.set(k, { v, metadata: o.metadata, ttl: o.expirationTtl }); }, delete: async k => { kv.delete(k); },
    getWithMetadata: async k => ({ value: (kv.get(k) || {}).v || null, metadata: (kv.get(k) || {}).metadata || null }),
    list: async ({ prefix }) => ({ keys: [...kv].filter(([k]) => k.startsWith(prefix)).map(([name, x]) => ({ name, metadata: x.metadata })), list_complete: true }) } };
  const go = async (path, { key = 'ipad-key', body } = {}) => { const r = await worker.fetch(new Request('https://x/api/kiosk/' + path, { method: body ? 'POST' : 'GET', headers: { 'x-kiosk-key': key }, body: body && JSON.stringify(body) }), env);
    return { code: r.status, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text() }; };
  return { go, kv, calls, people, setDown: v => { down = v; } };
}
test('nothing about a member is given out until they agree, and opting out works straight away', async () => {
  const w = world();
  for (const r of ['photo', 'status']) assert.deepEqual([(await w.go(r + '?clientId=101')).code, (await w.go(r + '?clientId=101')).body.error], [403, 'not_opted_in']);
  assert.equal((await w.go('optin', { body: { clientId: '101' } })).body.hasPhoto, true);
  assert.equal((await w.go('photo?clientId=101')).body, 'JPEG');
  assert.equal((await w.go('status?clientId=101')).body.reason, 'active');
  assert.deepEqual((await w.go('members')).body.members.map(m => [m.id, m.name, m.hasPhoto]), [['101', 'Ana Test', true]]);
  await w.go('optout', { body: { clientId: '101' } });
  assert.equal((await w.go('photo?clientId=101')).code, 403);
  assert.deepEqual((await w.go('members')).body.members, []);
});
test('only a member number, dates and wording version are stored', async () => {
  const w = world(); await w.go('optin', { body: { clientId: '101' } });
  const e = w.kv.get('optin:101'); assert.equal(e.v, '1'); assert.deepEqual(Object.keys(e.metadata).sort(), ['agreedAt', 'seen', 'version']); assert.equal(e.ttl, 365 * 86400);
});
test('refreshing an opt-in keeps the date and wording they agreed to', async () => {
  const w = world(); await w.go('optin', { body: { clientId: '101' } });
  const e = w.kv.get('optin:101'); e.metadata = { agreedAt: 5, version: 'old', seen: 0 }; await w.go('status?clientId=101');
  const m = w.kv.get('optin:101').metadata; assert.deepEqual([m.agreedAt, m.version, m.seen > 0], [5, 'old', true]);
});
test('under 18s, wrong keys, no photo, Mindbody down', async () => {
  const w = world();
  assert.equal((await w.go('optin', { body: { clientId: '102' } })).body.error, 'too_young');
  assert.deepEqual((await w.go('search?q=test')).body.clients.map(c => c.tooYoung), [false, true, false]);
  assert.equal((await w.go('members', { key: 'nope' })).code, 401);
  assert.equal((await w.go('members', { key: '' })).code, 401);
  assert.equal((await w.go('members', { key: 'app-key' })).code, 401);                                   // members' app may only opt people in or out
  assert.equal((await w.go('optin', { key: 'app-key', body: { clientId: '103' } })).body.ok, true);
  assert.equal((await w.go('photo?clientId=103')).body.error, 'no_photo');
  assert.equal((await w.go('optin?clientId=103')).code, 404);                                            // must be a POST
  w.setDown(true); assert.equal((await w.go('status?clientId=103')).body.error, 'mindbody_unavailable'); // never "no membership"
});
test('version 1.0 demo for Apple still works', async () => {
  const w = world(); const k = { key: 'app-review-demo' };
  assert.equal((await w.go('ping', k)).body.demo, true); assert.equal((await w.go('status?clientId=demo-1', k)).body.ok, true); assert.equal((await w.go('status?clientId=demo-2', k)).body.reason, 'owing');
  assert.equal((await w.go('members', k)).code, 404); assert.equal(w.calls.length, 0);
});
test('Mindbody takes at most 20 member numbers at a time, and everyone still comes back in order', async () => {
  for (const n of [20, 21, 145]) {
    const w = world(); const want = [];
    for (let i = 0; i < n; i++) { const id = String(5000 + i); w.people[id] = { Id: id, FirstName: 'M' + i, LastName: 'Test' }; w.kv.set('optin:' + id, { v: '1', metadata: { agreedAt: i + 1 } }); want.push(id); }
    const r = await w.go('members'); assert.equal(r.code, 200); assert.deepEqual(r.body.members.map(m => m.id), want);
    const asks = w.calls.filter(c => c.includes('/client/clients')); assert.equal(asks.length, Math.ceil(n / 20));
  }
  const w = world(); for (let i = 0; i < 30; i++) w.kv.set('optin:' + (5000 + i), { v: '1', metadata: {} });
  w.setDown(true); assert.equal((await w.go('members')).body.error, 'mindbody_unavailable');               // never a half list
});
