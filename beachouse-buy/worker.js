// Cloudflare Worker for the Beachouse buy app (planned name "beachouse-buy"). NOT LIVE YET.
// Sells one thing at the desk: a single entry. Buy now > name and email > photo > pay > welcome.
// The face check-in app is separate, with its own server. This one doesn't touch it.
//
// SETTINGS
//   Secrets: MB_API_KEY, MB_STAFF_USERNAME, MB_STAFF_PASSWORD   the Mindbody login this server uses
//            BUY_KEY    long random text, typed once into the desk device
//            SIGN_KEY   optional: long random text that signs the short-lived order tickets. Left out, it's made from the two lines above
//   Plain:   MB_SITE_ID = 5737058, MB_SERVICE_ID = 100333 (Beachouse Gym | Single Entry), MB_LOCATION_ID = 98 (the one the website sells from)
//            READER = 'square': an iPhone at the desk takes the tap itself, in Square's own free app, which this app opens with the
//                     amount filled in. The same setting works on an iPad in a Square Stand. Then also:
//                       SQUARE_APP_ID, SQUARE_LOCATION_ID, BUY_URL = this app's own address, exactly as typed into Square's developer page,
//                       MB_PAY_METHOD_ID, and the secret SQUARE_TOKEN = it only ever reads payments and orders
//                     'mindbody': the desk's own reader. Reception rings up the sale in Mindbody and this app sees it arrive
//                     'stripe': a separate Stripe reader that this server starts by itself. Then also:
//                       STRIPE_READER_ID (starts tmr_), MB_PAY_METHOD_ID = the Mindbody payment type those sales are recorded under,
//                       and the secret STRIPE_KEY = a restricted Stripe key: write on Payment Intents and Terminal, nothing else
//   D1 binding: BUY_DB (Mindbody login token, orders). Tables are in schema.sql
//   Cron: every 5 minutes, tidies up payments nobody finished
//   Every way, the card goes to Square, Mindbody or Stripe. This server never sees a card number.
//
// ADDRESSES (all POST /api/buy/... with the header x-buy-key)
//   price   { price, waiver }                                  read live from Mindbody
//   order   { firstName, lastName, email, agreed, waiverVersion, photo? } > { result: 'pay', ticket } | { result: 'reception' }
//   pay     { ticket } > { state: 'waiting' }                  asks the reader for the card
//                                or { state: 'reader_off' } if the reader isn't answering
//                                or, with Square, { state: 'waiting', open, ref }: open is the link that opens Square
//   paid    { ticket, txn? } > { state: 'waiting' | 'declined' | 'welcome' | 'paid_see_reception' }
//   cancel  { ticket } > { state: 'cancelled' } or, if a card was already on the reader, the same answer as paid
//   check   for the setup screen: is each part connected?

const MB_API = 'https://api.mindbodyonline.com/public/v6';
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const MINUTE = 60, DAY = 86400;
const SAVING_LIMIT = 40;             // seconds. A sale still being saved after this goes to reception
const MAX_PHOTO = 3000000;          // letters of base64, about 2.2 MB. Mindbody's own limit is 4 MB

// ---------- signing ----------
const enc = new TextEncoder();
async function hmac(env, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SIGN_KEY || 'beachouse-buy:' + env.BUY_KEY + ':' + env.MB_STAFF_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)))].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function ticket(env, orderId) { const body = orderId + '~' + (Date.now() + 20 * MINUTE * 1000); return body + '.' + await hmac(env, body); }
async function readTicket(env, t) {
  const [body, sig] = String(t || '').split('.');
  if (!body || !sameText(sig, await hmac(env, body))) return null;
  const [id, until] = body.split('~'); return Date.now() < Number(until) ? id : null;
}
function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------- storage: D1, because an order must never be recorded twice ----------
const sec = () => Math.floor(Date.now() / 1000);
export function d1Store(db) {
  const run = (sql, ...a) => db.prepare(sql).bind(...a);
  return {
    token: async () => { const r = await run("SELECT value FROM settings WHERE name = 'staff-token' AND until > ?", sec()).first(); return r ? r.value : null; },
    setToken: (v) => run("INSERT OR REPLACE INTO settings (name, value, until) VALUES ('staff-token', ?, ?)", v, sec() + 6 * DAY).run(),
    add: async (o) => { await run('INSERT INTO orders (id, client, cents, pay_id, step, at) VALUES (?, ?, ?, NULL, ?, ?)', o.id, o.client, o.cents, 'new', sec()).run(); await run("DELETE FROM orders WHERE at < ? AND step != 'stuck'", sec() - 30 * DAY).run(); },
    get: (id) => run('SELECT * FROM orders WHERE id = ?', id).first(),
    setPay: (id, payId) => run("UPDATE orders SET pay_id = ?, step = 'paying', at = ? WHERE id = ? AND step IN ('new', 'paying')", payId, sec(), id).run(),
    // True for only one caller, however many ask at once.
    move: async (id, from, to) => (await run('UPDATE orders SET step = ?, at = ? WHERE id = ? AND step = ?', to, sec(), id, from).run()).meta.changes === 1,
    // One Square payment can only ever pay for one order.
    claim: async (id, by) => { try { return (await run('UPDATE orders SET paid_by = ? WHERE id = ? AND (paid_by IS NULL OR paid_by = ?)', by, id, by).run()).meta.changes === 1; } catch { return false; } },
    left: async (before) => (await run("SELECT * FROM orders WHERE step = 'paying' AND at < ? LIMIT 20", before).all()).results
  };
}
const store = (env) => env.STORE || d1Store(env.BUY_DB);

// ---------- the card reader: Stripe Terminal, run from this server ----------
// One payment for each order, used again after a decline, so nobody can be charged twice.
export function stripeReader(env) {
  const call = async (path, body, key) => {
    const r = await (env.STRIPE_FETCH || fetch)('https://api.stripe.com/v1/' + path, { method: body ? 'POST' : 'GET', ...(body ? { body: new URLSearchParams(body).toString() } : {}),
      headers: { Authorization: 'Bearer ' + env.STRIPE_KEY, 'Stripe-Version': '2026-12-16.endive', ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) } });
    const d = await r.json().catch(() => ({})); if (r.ok) return d;
    const code = (d.error && d.error.code) || String(r.status); console.log('stripe', path.split('/')[0], r.status, code);
    throw Object.assign(new Error('stripe'), { code });
  };
  const reader = 'terminal/readers/' + env.STRIPE_READER_ID;
  const mine = (r, id) => r.action && r.action.process_payment_intent && r.action.process_payment_intent.payment_intent === id ? r.action : null;
  const status = async (id) => {
    const p = await call('payment_intents/' + id);
    if (p.status === 'succeeded') return 'paid'; if (p.status === 'canceled') return 'cancelled'; if (p.status !== 'requires_payment_method') return 'waiting';
    const a = mine(await call(reader), id);
    return a && a.status === 'in_progress' ? 'waiting' : 'declined';
  };
  return { status,
    create: async (o) => (await call('payment_intents', { amount: String(o.cents), currency: 'aud', 'allowed_payment_method_types[]': 'card_present', capture_method: 'automatic', description: 'Beachouse single entry', 'metadata[mindbody_client]': o.client, 'metadata[order]': o.id }, 'order-' + o.id)).id,
    // false = the reader didn't take it. A timeout can still have reached the reader, so that one is asked about, not assumed.
    ask: async (id) => { try { await call(reader + '/process_payment_intent', { payment_intent: id }); return true; } catch (e) { return e.code === 'terminal_reader_timeout' ? (await status(id)) !== 'declined' : false; } },
    // A card already being charged can't be stopped, so the answer afterwards is whatever Stripe says.
    cancel: async (id) => { if (mine(await call(reader), id)) await call(reader + '/cancel_action', {}).catch(() => {}); await call('payment_intents/' + id + '/cancel', {}).catch(() => {}); return status(id); },
    about: async () => { const r = await call(reader); return { label: r.label || '', online: r.status === 'online' }; } };
}

// ---------- the desk's own Mindbody card reader ----------
// Only Mindbody's checkout screen can start that reader (its developer documentation has no call for it, checked 28 Dec 2026).
// So reception rings up the single entry there, and this server watches the person's profile until the entry appears.
export function mindbodyReader(env) {
  const entries = async (client) => { const r = await mb(env, '/client/clientservices' + query({ clientId: client, limit: 200, showActiveOnly: false })); return r.ok ? r.data.ClientServices || [] : null; };
  const status = async (after, o) => { const all = await entries(o.client); return all && all.some((s) => String(s.ProductId) === String(env.MB_SERVICE_ID) && Number(s.Id) > Number(after)) ? 'paid' : 'waiting'; };
  return { desk: true, status, ask: async () => true, about: async () => ({ label: 'Mindbody', online: true }),
    // Remembers the newest thing on the profile, so an entry they bought last week never counts as today's.
    create: async (o) => { const all = await entries(o.client); if (!all) throw new Error('mindbody'); return String(all.reduce((m, s) => Math.max(m, Number(s.Id) || 0), 0)); },
    cancel: async (after, o) => (await status(after, o)) === 'paid' ? 'paid' : 'cancelled' };
}

// ---------- a tap on the iPhone itself, or an iPad in a Square Stand: Square's free app, opened by this one ----------
// Square's app is opened with a link, takes the card and comes back. Square can't take a link back once it's open, so:
// a second link is only given after Square says the first was cancelled, and every answer is checked with Square itself.
export function squareApp(env) {
  const call = async (path) => { const r = await (env.SQUARE_FETCH || fetch)('https://connect.squareup.com/v2/' + path, { headers: { Authorization: 'Bearer ' + env.SQUARE_TOKEN, accept: 'application/json' } });
    if (!r.ok) { console.log('square', path.split(/[/?]/)[0], r.status); return null; } return r.json(); };
  const good = (p, o) => p && p.status === 'COMPLETED' && p.location_id === env.SQUARE_LOCATION_ID && p.amount_money && p.amount_money.currency === 'AUD' && Number(p.amount_money.amount) === o.cents && Date.parse(p.created_at) >= (o.at - 120) * 1000;
  const mine = async (p, o, ref) => good(p, o) && await store(env).claim(o.id, p.id) ? 'paid' : null;
  const status = async (ref, o) => {
    if (o.txn) {   // Square's app gives its order number when it comes back
      const got = await call('orders/' + o.txn), sale = got && got.order, t = sale && sale.location_id === env.SQUARE_LOCATION_ID && (sale.tenders || [])[0];
      const p = t && await call('payments/' + (t.payment_id || t.id)); if (p && await mine(p.payment, o, ref)) return 'paid';
    }
    // It didn't come back, or the number didn't help: look for this order's own reference in the latest payments.
    const list = await call('payments?' + new URLSearchParams({ location_id: env.SQUARE_LOCATION_ID, begin_time: new Date((o.at - 120) * 1000).toISOString(), sort_order: 'DESC', limit: '50' }));
    if (!list) return 'waiting';
    for (const p of (list.payments || []).filter((x) => good(x, o))) {
      const sale = String(p.note || '').includes(ref) ? null : await call('orders/' + p.order_id);
      if ((String(p.note || '').includes(ref) || (sale && JSON.stringify(sale).includes(ref))) && await mine(p, o, ref)) return 'paid';
    }
    return o.said === 'cancelled' ? 'declined' : 'waiting';
  };
  return { phone: true, late: 60 * MINUTE, status,
    create: async (o) => 'BH-' + o.id.replace(/-/g, '').slice(0, 12).toUpperCase(),
    ask: async (ref, o) => 'square-commerce-v1://payment/create?data=' + encodeURIComponent(JSON.stringify({ amount_money: { amount: String(o.cents), currency_code: 'AUD' }, callback_url: env.BUY_URL, client_id: env.SQUARE_APP_ID, version: '1.3', location_id: env.SQUARE_LOCATION_ID, state: ref, notes: 'Beachouse single entry ' + ref, options: { supported_tender_types: ['CREDIT_CARD'], auto_return: true, skip_receipt: true } })),
    cancel: async (ref, o) => (await status(ref, o)) === 'paid' ? 'paid' : 'cancelled',
    about: async () => { const d = await call('locations/' + env.SQUARE_LOCATION_ID), l = d && d.location; return l ? { label: l.name || 'Square', online: l.status === 'ACTIVE' && l.currency === 'AUD' && (l.capabilities || []).includes('CREDIT_CARD_PROCESSING') } : null; } };
}
const card = (env) => env.PAY || (env.READER === 'square' ? squareApp(env) : env.READER === 'stripe' ? stripeReader(env) : mindbodyReader(env));

// ---------- Mindbody ----------
const siteOf = (env) => String(env.MB_SITE_ID || '5737058');
const go = (env, url, init) => (env.FETCH || fetch)(url, init);
async function staffToken(env, force = false) {
  if (!force) { const t = await store(env).token(); if (t) return t; }
  const r = await go(env, MB_API + '/usertoken/issue', { method: 'POST', headers: { 'Api-Key': env.MB_API_KEY, SiteId: siteOf(env), 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ Username: env.MB_STAFF_USERNAME, Password: env.MB_STAFF_PASSWORD }) });
  if (!r.ok) { console.log('mb token', r.status); return null; }
  const t = (await r.json()).AccessToken; if (t) await store(env).setToken(t);
  return t || null;
}
async function mb(env, path, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let r;
    try {
      const tok = await staffToken(env, attempt > 0); if (!tok) return { ok: false, code: 'login' };
      r = await go(env, MB_API + path, { method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}),
        headers: { 'Api-Key': env.MB_API_KEY, SiteId: siteOf(env), Authorization: tok, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) } });
    } catch { return { ok: false, code: 'offline' }; }
    if (r.status === 401 && attempt === 0) continue;
    const data = await r.json().catch(() => ({})); if (r.ok) return { ok: true, data };
    const e = data.Error || {}; console.log('mb', path.split('?')[0], r.status, e.Code || '');   // never the address: it can hold an email
    return { ok: false, code: e.Code || String(r.status), message: e.Message || '' };
  }
  return { ok: false, code: 'login' };
}
const query = (o) => '?' + new URLSearchParams(Object.entries(o).map(([k, v]) => ['request.' + k, String(v)]));

// The price comes from Mindbody, the same place the website reads it, so the two can't disagree.
async function priceNow(env) {
  const r = await mb(env, '/sale/services?ServiceIds=' + encodeURIComponent(env.MB_SERVICE_ID));
  const s = r.ok && (r.data.Services || []).find((x) => String(x.Id) === String(env.MB_SERVICE_ID)), p = s && Number(s.OnlinePrice ?? s.Price);
  return p > 0 ? p : null;
}
async function waiver(env) {
  const r = await mb(env, '/site/liabilitywaiver');   // NOT SEEN YET: the exact shape of the real answer, so both forms are read
  const d = r.ok ? r.data : {}, w = d.LiabilityWaiver && typeof d.LiabilityWaiver === 'object' ? d.LiabilityWaiver : d;
  const text = String(w.LiabilityWaiver || w.Text || w.Content || '').replace(/<(br|\/p|\/li|\/h\d)[^>]*>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
  return text ? { text, version: w.ModifiedDateTime || '' } : null;
}

// ---------- the order: a profile, then a photo. No money yet ----------
const text = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);
const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}]/gu, '');
const reception = (reason) => { console.log('order to reception', reason); return json({ result: 'reception' }); };
async function order(env, body) {
  const p = { firstName: text(body.firstName, 50), lastName: text(body.lastName, 50), email: text(body.email, 120).toLowerCase() };
  if (!plain(p.firstName) || !plain(p.lastName) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) return json({ error: 'bad_input' }, 400);
  if (body.agreed !== true) return json({ error: 'not_agreed' }, 400);
  const price = await priceNow(env); if (!price) return reception('no price');

  const mail = await mb(env, '/client/clients' + query({ searchText: p.email, limit: 50, includeInactive: true })); if (!mail.ok) return reception('mindbody down');
  const same = (mail.data.Clients || []).filter((c) => String(c.Email || '').trim().toLowerCase() === p.email);
  let id, fresh = false;
  if (same.length) {
    // They've been before. A typed email doesn't prove who they are, so nothing on that profile is changed or shown: it only gets the entry.
    const fits = same.filter((c) => plain(c.FirstName) === plain(p.firstName) && plain(c.LastName) === plain(p.lastName));
    if (fits.length !== 1) return reception('email on file under another name');
    id = fits[0].Id;
  } else {
    const made = await mb(env, '/client/addclient', { FirstName: p.firstName, LastName: p.lastName, Email: p.email, Country: 'AU', SendAccountEmails: true });
    id = made.ok && made.data.Client && made.data.Client.Id; if (!id) return reception(/required/i.test(made.code + made.message) ? 'Mindbody wants more details' : 'profile not saved');
    fresh = true;
  }
  let photoSaved = false;
  if (fresh) {
    const w = await mb(env, '/client/acceptliabilitywaiver', { ClientId: String(id), ...(body.waiverVersion ? { WaiverVersionDateTime: body.waiverVersion } : {}) });
    if (!w.ok) return reception('waiver not saved');
    const photo = typeof body.photo === 'string' ? body.photo.replace(/^data:image\/jpeg;base64,/, '') : '';
    photoSaved = photo.length >= 1000 && photo.length <= MAX_PHOTO && /^[A-Za-z0-9+/=]+$/.test(photo) && (await mb(env, '/client/uploadclientphoto', { ClientId: String(id), Bytes: photo })).ok;
  }
  const orderId = crypto.randomUUID();
  const o = { id: orderId, client: String(id), cents: Math.round(price * 100) }; await store(env).add(o);
  // The desk's sale can come at any moment from here, so the profile is looked at before the screen says to pay.
  if (card(env).desk) { let mark; try { mark = await card(env).create(o); } catch { return reception('mindbody down'); } await store(env).setPay(orderId, mark); }
  return json({ result: 'pay', how: card(env).desk ? 'desk' : card(env).phone ? 'phone' : 'reader', price, photoSaved, ticket: await ticket(env, orderId) });
}

// ---------- paying. Each order can be charged once and recorded once ----------
async function pay(env, o) {
  if (o.step === 'new') { o.pay_id = await card(env).create(o); await store(env).setPay(o.id, o.pay_id); }
  else if (o.step !== 'paying' || (await card(env).status(o.pay_id, o)) !== 'declined') return paid(env, o);   // one card request at a time
  const asked = await card(env).ask(o.pay_id, o);
  return json(card(env).phone ? { state: 'waiting', open: asked, ref: o.pay_id } : { state: asked ? 'waiting' : 'reader_off' });
}
async function paid(env, o) {
  if (o.step === 'new') return json({ error: 'not_started' }, 400);
  if (o.step === 'paying') { const now = await card(env).status(o.pay_id, o); if (now !== 'paid') return json({ state: now }); return json({ state: await record(env, o, true) }); }
  return json({ state: o.step === 'done' ? 'welcome' : o.step === 'saving' && o.at > sec() - SAVING_LIMIT ? 'waiting' : 'paid_see_reception' });
}
// Only ever called once the money has gone through.
async function record(env, o, cameIn) {
  if (!await store(env).move(o.id, 'paying', 'saving')) return 'waiting';   // another request is already saving it
  if (!card(env).desk) {   // with the Mindbody reader the sale is already in Mindbody
    const sale = await mb(env, '/sale/checkoutshoppingcart', { ClientId: o.client, LocationId: Number(env.MB_LOCATION_ID), Test: false, InStore: true, SendEmail: true,
      Items: [{ Item: { Type: 'Service', Metadata: { Id: Number(env.MB_SERVICE_ID) } }, Quantity: 1 }], Payments: [{ Type: 'Custom', Metadata: { Amount: o.cents / 100, Id: Number(env.MB_PAY_METHOD_ID) } }] });
    if (!sale.ok) { console.log('PAID BUT NOT SAVED', o.id, o.client); await store(env).move(o.id, 'saving', 'stuck'); return 'paid_see_reception'; }
  }
  if (cameIn) {   // they walk straight in, so the entry is used now. That's what stops it being used a second time
    const visit = await mb(env, '/client/addarrival', { ClientId: o.client, LocationId: Number(env.MB_LOCATION_ID), Test: false });
    if (!visit.ok || visit.data.ArrivalAdded === false) console.log('visit not saved', o.id, o.client);
  }
  await store(env).move(o.id, 'saving', 'done'); return 'welcome';
}
async function cancel(env, o) {
  if (o.step === 'new') return json({ state: 'cancelled' });
  if (o.step !== 'paying') return paid(env, o);
  const now = await card(env).cancel(o.pay_id, o); return now === 'paid' ? paid(env, o) : json({ state: now === 'declined' ? 'cancelled' : now });
}
// If the iPad went flat mid-payment: a card that went through is still recorded, and anything else is cancelled.
export async function tidy(env) {
  for (const o of await store(env).left(sec() - 4 * MINUTE)) {
    try { const now = await card(env).status(o.pay_id, o); if (now !== 'paid' && o.at > sec() - (card(env).late || 0)) continue;   // Square can still be open on the phone
      if (now === 'paid' || (now !== 'cancelled' && await card(env).cancel(o.pay_id, o) === 'paid')) await record(env, o, false); else await store(env).move(o.id, 'paying', 'ended'); } catch (e) { console.log('tidy', o.id, e && e.message); }
  }
}
async function check(env) {
  const [login, price, w, f, reader] = await Promise.all([staffToken(env).catch(() => null), priceNow(env), waiver(env), mb(env, '/client/requiredclientfields'), card(env).about().catch(() => null)]);
  return json({ login: !!login, price, waiver: !!w, needs: f.ok ? (f.data.RequiredClientFields || []).filter((x) => !/^(first ?name|last ?name|email)$/i.test(x)) : null, reader });
}

const NEEDS = { square: ['MB_PAY_METHOD_ID', 'SQUARE_TOKEN', 'SQUARE_APP_ID', 'SQUARE_LOCATION_ID', 'BUY_URL'], stripe: ['MB_PAY_METHOD_ID', 'STRIPE_KEY', 'STRIPE_READER_ID'] };
export async function handleBuy(request, env) {
  const route = new URL(request.url).pathname.replace(/^\/api\/buy\/?/, '').replace(/\/$/, '');
  if (['MB_API_KEY', 'MB_STAFF_USERNAME', 'MB_STAFF_PASSWORD', 'BUY_KEY', 'MB_SERVICE_ID', 'MB_LOCATION_ID', ...(NEEDS[env.READER] || []).filter((k) => !env.PAY || k === 'MB_PAY_METHOD_ID')].some((k) => !env[k]) || !(env.STORE || env.BUY_DB)) return json({ error: 'not_configured' }, 503);
  if (!sameText(request.headers.get('x-buy-key') || '', env.BUY_KEY)) return json({ error: 'bad_key' }, 401);
  if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
  const body = await request.json().catch(() => ({})) || {};
  if (route === 'price') { const [price, w] = await Promise.all([priceNow(env), waiver(env)]); return price && w ? json({ price, waiver: w }) : json({ error: 'mindbody' }, 502); }
  if (route === 'check') return check(env);
  if (route === 'order') return order(env, body);
  const step = { pay, paid, cancel }[route]; if (!step) return json({ error: 'not_found' }, 404);
  const id = await readTicket(env, body.ticket), o = id && await store(env).get(id);
  if (o) { o.txn = /^[\w-]{6,192}$/.test(body.txn || '') ? body.txn : ''; o.said = body.said === 'cancelled' ? 'cancelled' : ''; }
  return o ? step(env, o) : json({ error: 'expired' }, 400);
}

const FILES = {};

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname.startsWith('/api/buy')) { try { return await handleBuy(request, env); } catch (e) { console.log('buy', e && e.message); return json({ error: 'server' }, 500); } }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    const path = new URL(request.url).pathname, file = FILES[path === '/' ? '/index.html' : path];   // the one-file version made by build-worker.mjs
    return file ? new Response(file[1], { headers: { 'content-type': file[0], 'cache-control': 'no-cache', 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } }) : new Response('Not found', { status: 404 });
  },
  scheduled: (event, env, ctx) => ctx.waitUntil(tidy(env))
};
