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

const FILES = {"/index.html":["text/html;charset=utf-8","<!DOCTYPE html>\n<html lang=\"en-AU\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\"><meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black\"><meta name=\"robots\" content=\"noindex\">\n<title>Beachouse buy</title><link rel=\"stylesheet\" href=\"style.css\"><style>html,body{height:100%;margin:0;background:#000}</style></head>\n<body><div id=\"kiosk\"></div>\n<script src=\"words.js\"></script><script src=\"app.js\"></script>\n<script>\n  // Talks to this app's own server. The desk key is typed once, on this device.\n  const KEY = 'beachouse_buy_key';\n  const deskKey = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };\n  // Square's app comes back to this page with its answer in the address. It's read once, then taken out of the address.\n  const back = (() => { try { return JSON.parse(new URLSearchParams(location.search).get('data')); } catch { return null; } })();\n  if (location.search) history.replaceState(null, '', location.pathname);\n  const PAYING = 'beachouse_buy_paying';\n  const hold = { save: (o) => { try { localStorage.setItem(PAYING, JSON.stringify(o)); } catch {} }, load: () => { try { return JSON.parse(localStorage.getItem(PAYING)); } catch { return null; } }, clear: () => { try { localStorage.removeItem(PAYING); } catch {} } };\n  startBuy({\n    back, hold,\n    api: async (route, body, key = deskKey()) => { const r = await fetch('/api/buy/' + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-buy-key': key }, body: JSON.stringify(body || {}) }); return r.json(); },\n    saveKey: (k) => localStorage.setItem(KEY, k), hasKey: !!deskKey(), words: WORDS\n  });\n</script></body></html>\n"],"/style.css":["text/css;charset=utf-8",":root{--black:#000;--white:#fff;--grey:#9b9b9b;--line:#3a3a3a;--box:#141414;--ok:#0f8a43;--desk:#333}\n*{box-sizing:border-box;margin:0;min-width:0;-webkit-tap-highlight-color:transparent}\n#kiosk{position:relative;height:100%;background:var(--black);color:var(--white);font:18px/1.45 'Helvetica Neue',Helvetica,Arial,sans-serif;overflow:hidden;touch-action:manipulation}\n#kiosk .screen{position:absolute;inset:0;overflow-y:auto;-webkit-overflow-scrolling:touch;display:flex;flex-direction:column;align-items:center;padding:calc(env(safe-area-inset-top) + 20px) 20px calc(env(safe-area-inset-bottom) + 24px)}\n#kiosk .in{width:100%;max-width:520px;margin:auto;display:flex;flex-direction:column;gap:12px}\n#kiosk .brand{font-weight:800;letter-spacing:.3em;font-size:14px;align-self:flex-start;max-width:100%}\n#kiosk h1{font-size:clamp(28px,7vw,44px);line-height:1.08;letter-spacing:-.02em;font-weight:800;text-wrap:balance}\n#kiosk p{color:#c9c9c9}\n#kiosk .err{color:#fff;font-weight:700}\n#kiosk button{font:inherit;font-weight:700;border:0;border-radius:14px;min-height:60px;padding:14px 18px;width:100%;background:var(--white);color:var(--black);cursor:pointer}\n#kiosk button.second{background:transparent;color:var(--white);box-shadow:inset 0 0 0 1.5px #6a6a6a}\n#kiosk button.quiet{background:transparent;color:#d6d6d6;min-height:48px;font-weight:500;text-decoration:underline;text-underline-offset:4px}\n#kiosk button:disabled{opacity:.38;cursor:default}\n#kiosk :focus-visible{outline:3px solid #fff;outline-offset:3px}\n#kiosk .box{display:block;background:var(--box);border:1.5px solid var(--line);border-radius:14px;padding:9px 16px 8px}\n#kiosk .box:focus-within{border-color:#fff}\n#kiosk .box span{display:block;font-size:14px;color:#b5b5b5}\n#kiosk .box input{width:100%;border:0;background:none;color:#fff;font:inherit;font-size:21px;padding:2px 0 4px;outline:none}\n#kiosk .read{background:var(--box);border:1.5px solid var(--line);border-radius:14px;padding:14px 16px;max-height:34vh;overflow-y:auto;font-size:16px;color:#ddd;white-space:pre-line}\n#kiosk .read b{display:block;color:#fff;margin:10px 0 2px}#kiosk .read b:first-child{margin-top:0}\n#kiosk .tick{display:flex;gap:14px;align-items:center;background:var(--box);border:1.5px solid var(--line);border-radius:14px;padding:15px 16px;cursor:pointer}\n#kiosk .tick input{width:28px;height:28px;flex:none;accent-color:#fff;margin:0}\n#kiosk .cam{width:min(300px,42vh,100%);aspect-ratio:1;border-radius:50%;overflow:hidden;background:#1a1a1a;margin:4px auto;display:grid;place-items:center;color:#8d8d8d}\n#kiosk .cam video,#kiosk .cam img{width:100%;height:100%;object-fit:cover}#kiosk .cam video{transform:scaleX(-1)}\n#kiosk .cam svg{width:46%}\n#kiosk .screen.ok{background:var(--ok)}#kiosk .screen.desk{background:var(--desk)}\n#kiosk .ok p,#kiosk .desk p{color:#fff}\n#kiosk .mark{width:clamp(110px,24vh,190px)}\n#kiosk .steps{font-size:14px;color:#b5b5b5}\n#kiosk .price{font-size:clamp(76px,22vw,150px);line-height:.95;letter-spacing:-.05em;font-weight:800;margin:4px 0 6px;font-variant-numeric:tabular-nums}\n#kiosk .big{font-size:clamp(20px,5vw,28px);line-height:1.25;color:#fff;font-weight:700}\n#kiosk .card{width:clamp(120px,34vw,190px);margin:14px 0 4px}\n@media(prefers-reduced-motion:no-preference){#kiosk .card path{animation:tap 1.6s ease-in-out infinite}@keyframes tap{50%{opacity:.45}}}\n@media(max-height:640px){#kiosk .screen{padding-block:12px}#kiosk .in{gap:8px}#kiosk button{min-height:50px}}\n@media(prefers-reduced-motion:no-preference){#kiosk .in{animation:in .16s ease-out}@keyframes in{from{opacity:0;transform:translateY(6px)}}}\n#kiosk .name{background:var(--box);border:1.5px solid var(--line);border-radius:14px;padding:14px 16px;overflow-wrap:anywhere}\n"],"/app.js":["text/javascript;charset=utf-8","// The buy app's screens. Everything someone types is wiped when they finish, start over or walk away.\nfunction startBuy({ api, words, saveKey, hasKey = true, madeUpPhoto = null, pretendCard = null, saved = null, pollMs = 1200, deskPollMs = 5000, onScreen = () => {}, back = null, openPay = (link) => { location.href = link; }, hold = { save() {}, load: () => null, clear() {} } }) {\n  const root = document.getElementById('kiosk');\n  const blank = () => ({ firstName: '', lastName: '', email: '', agreed: false, photo: '', ticket: '', msg: '', how: '', link: '', ref: '', txn: '', opened: false, noCamera: false });\n  let s = blank(), shop = null, now = '', timer = null, poll = null, stream = null, busy = false, visit = 0;\n  const esc = (v) => String(v == null ? '' : v).replace(/[&<>\"']/g, (c) => '&#' + c.charCodeAt(0) + ';');\n  const $ = (q) => root.querySelector(q), $$ = (q) => [...root.querySelectorAll(q)];\n  const money = () => '$' + (Number.isInteger(shop.price) ? shop.price : shop.price.toFixed(2));\n  const btn = (act, label, kind = '') => `<button type=\"button\" data-do=\"${act}\" class=\"${kind}\">${label}</button>`;\n  const box = (id, label, more = '') => `<label class=\"box\"><span>${label}</span><input id=\"${id}\" value=\"${esc(s[id])}\" autocomplete=\"off\" autocorrect=\"off\" spellcheck=\"false\" ${more}></label>`;\n  const note = () => s.msg ? `<p class=\"err\" role=\"alert\">${esc(s.msg)}</p>` : '';\n  const steps = (n) => `<p class=\"steps\">Step ${n} of 3</p>`;\n  const person = '<svg viewBox=\"0 0 100 100\" fill=\"currentColor\" aria-hidden=\"true\"><circle cx=\"50\" cy=\"34\" r=\"19\"/><path d=\"M12 92c0-24 16-34 38-34s38 10 38 34z\"/></svg>';\n  const tick = '<svg class=\"mark\" viewBox=\"0 0 100 100\" fill=\"none\" stroke=\"#fff\" stroke-width=\"13\" aria-hidden=\"true\"><path d=\"M12 54l25 26 51-58\"/></svg>';\n  const card = '<svg class=\"card\" viewBox=\"0 0 120 84\" fill=\"none\" stroke=\"#fff\" stroke-width=\"5\" stroke-linecap=\"round\" aria-hidden=\"true\"><rect x=\"4\" y=\"14\" width=\"74\" height=\"56\" rx=\"8\"/><path d=\"M4 32h74M16 54h22M90 28q9 14 0 28M102 20q15 22 0 44\"/></svg>';\n\n  const SCREENS = {\n    setup: () => ({ html: `<h1>Set up this device</h1><p>Type the desk key once. It stays on this device.</p><label class=\"box\"><span>Desk key</span><input id=\"key\" type=\"password\" autocomplete=\"off\"></label>${note()}${btn('test', 'Test and save')}` }),\n    wait: () => ({ html: `<h1>${esc(s.msg || 'One moment')}</h1>` }),\n    closed: () => ({ look: 'desk', html: `<h1>Please buy at reception</h1><p>This screen can\\u2019t sell right now.</p>${btn('restart', 'Try again', 'second')}` }),\n    buy: () => ({ html: `<h1>Single entry</h1><b class=\"price\">${money()}</b><p>1 entry only, valid today. No re-entry. No refunds for change of mind.</p>${btn('start', 'Buy now')}` }),\n    details: () => ({ wait: 150, html: `${steps(1)}<h1>Your details</h1>${box('firstName', 'First name', 'autocapitalize=\"words\"')}${box('lastName', 'Last name', 'autocapitalize=\"words\"')}${box('email', 'Email', 'type=\"email\" inputmode=\"email\" autocapitalize=\"none\"')}<label class=\"tick\"><input type=\"checkbox\" id=\"agreed\" ${s.agreed ? 'checked' : ''}><span>I\\u2019m 16 or over and I agree to the waiver, terms and privacy policy</span></label>${note()}${btn('photo', 'Next')}${btn('read', 'Read the waiver, terms and privacy policy', 'quiet')}${btn('restart', 'Start over', 'second')}` }),\n    read: () => ({ wait: 300, html: `<h1>Waiver, terms and privacy</h1><div class=\"read\" tabindex=\"0\"><b>Waiver</b>${esc(shop.waiver.text)}<b>Terms</b>${esc(words.terms)}<b>Privacy</b>${esc(words.privacy)}</div>${btn('back', 'Back')}` }),\n    photo: () => ({ wait: 150, html: `${steps(2)}<h1>Your photo</h1><p>Reception uses it to check it\\u2019s you.</p><div class=\"cam\">${s.photo ? `<img src=\"${esc(s.photo)}\" alt=\"Your photo\">` : stream ? '<video autoplay playsinline muted></video>' : person}</div>${note()}${\n      s.photo ? btn('order', 'Next') + btn('camera', 'Take it again', 'second') : (stream ? btn('snap', 'Take photo') : btn('camera', 'Open the camera')) + (madeUpPhoto ? btn('madeup', 'Demo: use a made-up photo', 'second') : '') + (s.noCamera && !madeUpPhoto ? btn('order', 'Carry on without a photo', 'second') : '')}${btn('restart', 'Start over', 'quiet')}` }),\n    pay: () => s.how === 'desk'\n      ? { html: `${steps(3)}<h1>Pay ${money()} at the desk</h1>${card}<p class=\"big\" role=\"status\">Reception will start the card reader. Then tap your card.</p><p>Your name for reception</p><p class=\"big name\">${esc(s.firstName)} ${esc(s.lastName)}</p>${pretendCard ? btn('tap', 'Demo: reception takes the payment') : ''}${btn('stop', 'Cancel', 'quiet')}` }\n      : s.how === 'phone' ? { html: `${steps(3)}<h1>Pay ${money()}</h1>${card}<p class=\"big\" role=\"status\">${s.msg ? esc(s.msg) : s.opened ? 'Finish paying in Square. This screen changes when it\\u2019s done.' : 'Press Pay now, then tap your card when it asks.'}</p>${s.opened ? '' : btn('openpay', 'Pay now')}${btn('stop', 'Cancel', 'quiet')}` }\n      : { html: `${steps(3)}<h1>Pay ${money()}</h1>${card}<p class=\"big\" role=\"status\">${s.msg ? esc(s.msg) : 'Tap your card on the card reader'}</p>${s.msg ? btn('again', 'Try again') : ''}${btn('stop', 'Cancel', 'quiet')}` },\n    welcome: () => ({ look: 'ok', wait: 8, html: `${tick}<h1>Welcome to Beachouse, ${esc(s.firstName)}</h1><p class=\"big\">You may enter.</p>` }),\n    reception: () => ({ look: 'desk', wait: 45, html: `<h1>Please see reception</h1><p>They\\u2019ll finish this with you. You haven\\u2019t been charged.</p>${btn('restart', 'Done')}` }),\n    paidhelp: () => ({ look: 'desk', wait: 120, html: `<h1>You\\u2019ve paid. Please see reception</h1><p>Your card went through, but your entry didn\\u2019t save. Don\\u2019t pay again.</p>${btn('restart', 'Done')}` }),\n    unsure: () => ({ look: 'desk', wait: 120, html: `<h1>Please see reception</h1><p>We lost the connection, so we can\\u2019t tell if your card was charged. Reception will check. Don\\u2019t pay again yet.</p>${btn('restart', 'Done')}` })\n  };\n\n  function show(name) {\n    now = name; const v = SCREENS[name]();\n    root.innerHTML = `<section class=\"screen ${v.look || ''}\" data-screen=\"${name}\"><div class=\"brand\">BEACHOUSE</div><div class=\"in\">${v.html}</div></section>`;\n    if (stream && $('video')) $('video').srcObject = stream;\n    refresh(); touch(); onScreen(name);\n  }\n  const leave = () => now === 'pay' ? stop() : restart();\n  function touch() { clearTimeout(timer); const w = now === 'pay' ? (s.how === 'desk' || s.opened ? 300 : 90) : (SCREENS[now]() || {}).wait; if (w) timer = setTimeout(leave, w * 1000); }\n  async function restart() {\n    visit++; busy = false; clearTimeout(poll); cameraOff(); s = blank(); hold.clear(); const mine = visit;\n    if (!words.ready) return show('closed');\n    if (shop && shop.waiver) show('buy'); else show('wait');\n    let r; try { r = await api('price', {}); } catch { r = {}; }           // a new price or waiver shows for the next person\n    if (mine !== visit) return; const was = shop && shop.price;\n    if (r.price && r.waiver) { shop = r; if (now === 'wait' || (now === 'buy' && was !== r.price)) show('buy'); } else if (now === 'wait' || now === 'buy') { shop = null; show('closed'); }\n  }\n  const emailOk = () => /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(s.email.trim());\n  function refresh() { if (now === 'details') $('[data-do=\"photo\"]').disabled = !(s.firstName.trim() && s.lastName.trim() && emailOk() && s.agreed); }\n  function say(screen, msg) { s.msg = msg; show(screen); s.msg = ''; }\n  async function ask(route, body, waiting, after) {\n    if (busy) return; busy = true; const mine = visit; if (waiting) say('wait', waiting);\n    let r; try { r = await api(route, body); } catch { r = { error: 'offline' }; }\n    if (mine !== visit) return; busy = false; after(r || {});\n  }\n\n  // ---------- camera: on when they reach the photo step, off as soon as the photo is taken ----------\n  function cameraOff() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; }\n  async function cameraOn() {\n    const mine = visit; s.photo = ''; show('photo');\n    try { const got = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 } }, audio: false }); if (mine !== visit || now !== 'photo' || s.photo) return got.getTracks().forEach((t) => t.stop()); cameraOff(); stream = got; show('photo'); }\n    catch { if (mine === visit && now === 'photo' && !s.photo) { s.noCamera = true; say('photo', madeUpPhoto ? 'The camera isn\\u2019t available here.' : 'The camera isn\\u2019t working. Reception can take your photo.'); } }\n  }\n  function snap() {\n    const v = $('video'); if (!v || !v.videoWidth) return; const c = document.createElement('canvas'), side = Math.min(v.videoWidth, v.videoHeight);\n    c.width = c.height = 720; c.getContext('2d').drawImage(v, (v.videoWidth - side) / 2, (v.videoHeight - side) / 2, side, side, 0, 0, 720, 720);\n    s.photo = c.toDataURL('image/jpeg', .85); cameraOff(); show('photo');\n  }\n  function ding() { try { const a = ding.a || (ding.a = new (window.AudioContext || window.webkitAudioContext)()); a.resume(); [880, 1320].forEach((f, i) => { const o = a.createOscillator(), g = a.createGain(), t = a.currentTime + i * .14; o.frequency.value = f; g.gain.setValueAtTime(.18, t); g.gain.exponentialRampToValueAtTime(.001, t + .4); o.connect(g).connect(a.destination); o.start(t); o.stop(t + .42); }); } catch { /* no sound */ } }\n\n  // ---------- paying: the card reader does the card. This screen only waits for its answer ----------\n  let lost = 0;\n  function startPay() { lost = 0; s.msg = ''; if (s.how !== 'phone') show('pay'); ask('pay', { ticket: s.ticket }, s.how === 'phone' ? 'One moment' : '', (r) => { if (r.open) ready(r, ''); else if (r.state) answer(r); else show('unsure'); }); }\n  // On an iPhone the card is tapped in Square's app. What's needed to carry on is kept on the phone until this person is done.\n  let looks = 0;\n  function ready(r, msg) { s.link = r.open; s.ref = r.ref; s.txn = ''; s.opened = false; say('pay', msg); }\n  function openSquare() { s.opened = true; looks = 0; hold.save({ ticket: s.ticket, ref: s.ref, firstName: s.firstName, price: shop.price, at: Date.now() }); show('pay'); poll = setTimeout(check, deskPollMs); openPay(s.link); }\n  function comeBack(b) {\n    clearTimeout(poll); if (busy) { poll = setTimeout(() => comeBack(b), 50); return; }\n    looks = 0; const code = b && b.error_code;\n    if (!b || b.state !== s.ref || code === 'could_not_perform') { show('pay'); return check(); }   // still open in Square, or the page was only reloaded\n    if (b.status === 'ok') { s.txn = b.transaction_id || ''; s.told = true; say('wait', 'Checking your payment'); return check(); }\n    ask('pay', { ticket: s.ticket, said: 'cancelled' }, 'One moment', (r) => { if (r.open) ready(r, code === 'payment_canceled' ? 'That was cancelled. You haven\\u2019t been charged.' : 'Square couldn\\u2019t take the payment. You haven\\u2019t been charged. Try again, or see reception.'); else if (r.state) answer(r); else show('unsure'); });\n  }\n  function answer(r) {\n    clearTimeout(poll);\n    if (r.state === 'waiting' && s.told && ++looks > 15) show('unsure');   // Square says paid, but this server can't find it\n    else if (r.state === 'waiting') { lost = 0; poll = setTimeout(check, s.how === 'reader' || s.told ? pollMs : deskPollMs); }\n    else if (r.state === 'declined') say('pay', 'That didn\\u2019t go through. You haven\\u2019t been charged.');\n    else if (r.state === 'reader_off') say('pay', 'The card reader isn\\u2019t answering. You haven\\u2019t been charged.');\n    else if (r.state === 'welcome') { hold.clear(); show('welcome'); ding(); }\n    else if (r.state === 'paid_see_reception') show('paidhelp');\n    else if (r.state === 'cancelled') restart();\n    else if (++lost < 5) poll = setTimeout(check, pollMs * 2); else show('unsure');\n  }\n  function check() { if (busy) { poll = setTimeout(check, 200); return; } ask('paid', { ticket: s.ticket, ...(s.txn ? { txn: s.txn } : {}) }, '', answer); }\n  function stop() { clearTimeout(poll); if (busy) { poll = setTimeout(stop, 200); return; } ask('cancel', { ticket: s.ticket }, 'One moment', (r) => r.state ? answer(r) : show('unsure')); }\n\n  const DO = {\n    restart, start: () => show('details'), read: () => show('read'), back: () => show('details'), camera: cameraOn, snap, photo: cameraOn,\n    madeup: () => { cameraOff(); s.photo = madeUpPhoto(); show('photo'); },\n    order: () => { cameraOff(); ask('order', { firstName: s.firstName, lastName: s.lastName, email: s.email, agreed: s.agreed, waiverVersion: shop.waiver.version, ...(s.photo ? { photo: s.photo } : {}) }, 'One moment', (r) => {\n      if (r.result === 'pay') { s.ticket = r.ticket; s.how = r.how; s.photo = ''; shop.price = r.price; startPay(); } else if (r.error === 'bad_input') say('details', 'Check your name and email.'); else show('reception'); }); },\n    again: startPay, stop, openpay: openSquare,\n    tap: () => pretendCard(),\n    test: async () => { const k = $('#key').value.trim(); let r; say('wait', 'Checking'); try { r = await api('check', {}, k); } catch { r = {}; }\n      const bad = r.error === 'bad_key' ? 'That key isn\\u2019t right.' : r.error === 'not_configured' ? 'The server isn\\u2019t set up yet.' : r.login === undefined ? 'The server didn\\u2019t answer.' : !r.login ? 'Mindbody didn\\u2019t accept the login.' : !r.price ? 'No price came back from Mindbody.' : !r.waiver ? 'No waiver came back from Mindbody.' : r.needs && r.needs.length ? 'Mindbody also insists on: ' + r.needs.join(', ') + '.' : !r.reader ? 'The card payments aren\\u2019t connected.' : !r.reader.online ? 'The card reader is off, or the payment account can\\u2019t take cards yet.' : '';\n      if (bad) return say('setup', bad); saveKey(k); restart(); }\n  };\n  root.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b || b.disabled) return; touch(); const act = b.dataset.do; if (act && (!busy || ['restart', 'stop', 'tap'].includes(act))) DO[act](); });\n  root.addEventListener('input', (e) => { const t = e.target; touch(); if (t.id === 'agreed') s.agreed = t.checked; else if (t.id in s) s[t.id] = t.value; refresh(); });\n  // Enter moves to the next empty box, then presses the main button.\n  root.addEventListener('keydown', (e) => { if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return; e.preventDefault();\n    const next = $$('.box input').find((i) => !i.value.trim()); if (next && next !== e.target) return next.focus(); const b = $('.in [data-do]:not(.second):not(.quiet)'); if (b && !b.disabled) b.click(); else e.target.blur(); });\n  document.addEventListener('visibilitychange', () => { if (document.hidden && !madeUpPhoto && ['details', 'read', 'photo'].includes(now)) restart(); });\n\n  const kept = hasKey && hold.load();\n  if (kept && kept.at > Date.now() - 15 * 60000) { shop = { price: kept.price }; s = { ...s, ...kept, how: 'phone', opened: true }; comeBack(back); }\n  else if (!hasKey) show('setup'); else restart().then(() => { if (saved && ['details', 'photo'].includes(saved.now) && now === 'buy') { s = { ...s, ...saved.s }; show(saved.now); } });\n  return { restart: leave, back: comeBack, fill: (p) => { restart(); if (shop) { s = { ...s, ...p }; show('details'); } }, keep: () => ({ now, s: { ...s, photo: '', ticket: '', msg: '' } }) };\n}\n"],"/words.js":["text/javascript;charset=utf-8","// The terms and privacy words behind \"Read the waiver, terms and privacy policy\". The waiver itself is read live from Mindbody.\n// Copied word for word from beachousebondi.com on 28 Dec 2026: the Single Entry terms on the join page and /privacy-policy.\n// If either changes there, change it here too. Setting ready to false stops the app selling.\nconst WORDS = { ready: true, terms: `BEACHOUSE SINGLE ENTRY PASS TERMS\n\n1. Pass and Payment: This pass is a single upfront payment for one (1) entry to Beachouse Gym.\n2. Validity: The pass is valid for one entry on the date you choose at checkout only. Once you leave the gym the pass is used; there is no re-entry. An unused pass expires at close of business on that date.\n3. No Refunds: All sales are final. No refunds will be given for any reason, including change of mind, unused time, missed visits, injury, illness, moving away or closure for public holidays or maintenance, except where a refund is required by Australian Consumer Law.\n4. No Suspensions or Cancellations: This pass cannot be suspended, paused, extended, cancelled, transferred or exchanged for another product.\n5. No Cooling-Off Period: There is no cooling-off period. Your agreement starts as soon as you pay.\n6. Personal Use: This pass is strictly personal and non-transferable. You must check in at reception on every visit using your own account and barcode. Sharing access will result in the pass being cancelled without refund.\n7. Age: You must be 16 or older. No minors are permitted.\n8. Health and Safety: It is your responsibility to ensure you are medically fit to train. The gym is monitored by CCTV in workout areas only.\n9. Facility Rules: All Beachouse facility rules and House Etiquette apply: re-rack your weights, wipe down after use, share between sets, towel on benches, calls and texting off the machines, ask before filming others, lower weights rather than dropping them, bags in lockers. Activewear and enclosed shoes are required. Beachouse may refuse entry or cancel a pass without refund for breaches of these rules.`, privacy: `Last updated 12 December 2026\n\nBeachouse Bondi (gym) and 38 Degrees The Bathhouse operate together at 180 Campbell Parade, Bondi Beach NSW 2026. We respect your privacy and handle your personal information in line with the Privacy Act 1988 (Cth) and the Australian Privacy Principles. This policy explains what we collect, why, how we keep it safe, and how you can access it.\n\n1. What we collect\nContact and identity details: name, email, phone, date of birth and address, to set up your account and manage bookings, receipts and memberships.\nHealth information: answers you give in our waiver and booking forms (for example injuries, medical conditions, pregnancy), so we can keep you safe when you train and use the bathhouse.\nYour profile photo: so reception can confirm it's you when you scan in.\nPayment details: processed and held by our payment providers. We do not store full card or bank numbers ourselves.\nBookings, visits and purchases: to run your membership, passes, suspensions, bookings and member perks.\nWebsite use: IP address, browser type, pages visited and similar data, to run and improve our website. Our website uses cookies.\n\n2. How we use it\nWe use your information to provide our services, manage bookings and payments, keep you safe, contact you about your account, meet our legal obligations and, if you agree, send you news and offers. You can unsubscribe from marketing at any time. We do not sell your personal information.\n\n3. Automated photo check\nWhen you take your profile photo online, a computer program checks that it meets our photo rules (one person, face clearly visible, no sunglasses or hat, large enough to recognise you). If it doesn't, you're asked to take another, and your pass and member bookings aren't available until a photo passes. The program does not identify who you are or compare you with anyone else. If you think your photo was wrongly rejected, ask at reception and a staff member will review it.\n\n4. Who we share it with\nWe share only what's needed with the service providers that run our business: our booking and membership systems (including Mindbody and Trybe), our website hosts (Squarespace and Shopify), payment providers, our web services provider (Cloudflare), and our email provider (Google). Some of these providers store information overseas, including in the United States. We may also disclose information where required by law.\n\n5. Keeping it safe\nWe limit access to staff who need it, protect our systems with secure logins, use encrypted connections, and choose providers with strong security. No system is completely secure, so we can't guarantee your information will never be accessed without permission. If a data breach is likely to cause you serious harm, we will notify you and the Office of the Australian Information Commissioner as required by law.\n\n6. How long we keep it\nWe keep your information while you're a customer and for a reasonable time afterwards to meet legal, tax and insurance obligations, then delete or de-identify it.\n\n7. Access, correction and complaints\nYou can ask to see or correct the personal information we hold about you, or make a privacy complaint, by emailing support@beachousebondi.com. We'll respond within 30 days. If you're not satisfied with our response, you can contact the Office of the Australian Information Commissioner at oaic.gov.au.\n\n8. Your consent\nBy booking with us, buying from us or completing our waiver, you consent to us collecting and handling your personal information, including your health information and photo, as described in this policy.\n\n9. Changes\nWe may update this policy from time to time. The latest version is always on beachousebondi.com.` };\n"]};

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname.startsWith('/api/buy')) { try { return await handleBuy(request, env); } catch (e) { console.log('buy', e && e.message); return json({ error: 'server' }, 500); } }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    const path = new URL(request.url).pathname, file = FILES[path === '/' ? '/index.html' : path];   // the one-file version made by build-worker.mjs
    return file ? new Response(file[1], { headers: { 'content-type': file[0], 'cache-control': 'no-cache', 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } }) : new Response('Not found', { status: 404 });
  },
  scheduled: (event, env, ctx) => ctx.waitUntil(tidy(env))
};
