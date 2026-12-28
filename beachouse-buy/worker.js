// Cloudflare Worker for the Beachouse buy app (planned name "beachouse-buy"). It can't sell until its keys are in.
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
//                     'mindbody' (the one in use): everything is paid through Mindbody. The pay screen gives three ways and the app sees
//                     the sale arrive: scan a code and use Apple Pay or Google Pay on your own phone, type a card, or tap on the desk's
//                     own reader, which reception starts in Mindbody
//                     'stripe': a separate Stripe reader that this server starts by itself. Then also:
//                       STRIPE_READER_ID (starts tmr_), MB_PAY_METHOD_ID = the Mindbody payment type those sales are recorded under,
//                       and the secret STRIPE_KEY = a restricted Stripe key: write on Payment Intents and Terminal, nothing else
//   D1 binding: BUY_DB (Mindbody login token, orders). Tables are in schema.sql
//   Cron: every 5 minutes, tidies up payments nobody finished
//   Taps, Apple Pay and Google Pay: this server never sees a card number. A typed card passes through to Mindbody, the same way the
//   website's checkout does it, and is never stored or written to a log.
//
// ADDRESSES (all POST /api/buy/... with the header x-buy-key)
//   price   { price, waiver }                                  read live from Mindbody
//   who     { firstName, lastName, email } > { ok } | { error: 'other_name' } if several profiles share that email and none has that name
//   photo   { photo } > { ok: true } | { ok: false, reason }   a small copy, checked against the photo rules and not kept
//   order   { firstName, lastName, email, agreed, waiverVersion, photo? } > { result: 'pay', ticket } | { result: 'reception' }
//   pay     { ticket } > { state: 'waiting' }                  asks the reader for the card
//                                or { state: 'reader_off' } if the reader isn't answering
//                                or, with Square, { state: 'waiting', open, ref }: open is the link that opens Square
//   paid    { ticket, txn? } > { state: 'waiting' | 'declined' | 'welcome' | 'paid_see_reception' }
//   cancel  { ticket } > { state: 'cancelled' } or, if a card was already on the reader, the same answer as paid
//   card    { ticket, number, expiry, cvv, name } > the same answers as paid, or 'unsure', or { error: 'bad_card' } with nothing charged
//   check   for the setup screen: is each part connected?
// FOR THE CUSTOMER'S OWN PHONE (no key; the signed code in the address only lets them pay for that one order, for 20 minutes)
//   GET  /pay?o=CODE           the page with the Apple Pay or Google Pay button
//   POST /pay/start            { o, method } > { go: Mindbody's own payment page } or { state: 'paid' }
//   GET  /pay/return?o=CODE&paymentAccessToken=...   where Mindbody's page sends them back to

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
// The phone's code is short, so the square to scan stays easy to read. It's signed with other words, so it never works as the desk's ticket.
async function phoneCode(env, orderId) { const body = orderId.replace(/-/g, '') + '~' + Math.floor(Date.now() / 1000 + 20 * MINUTE).toString(36); return body + '.' + (await hmac(env, 'phone:' + body)).slice(0, 32); }
async function readPhoneCode(env, c, late = 0) {
  const m = /^(([0-9a-f]{32})~([0-9a-z]{1,12}))\.([0-9a-f]{32})$/.exec(String(c || '')); if (!m) return null; const [, body, id, until, sig] = m;
  if (!sameText(sig, (await hmac(env, 'phone:' + body)).slice(0, 32)) || sec() >= parseInt(until, 36) + late) return null;
  return id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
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

// ---------- paid through Mindbody: on their phone, with a typed card, or on the desk's own reader ----------
// However it's paid, the entry lands on the person's profile, and that's what the desk screen waits for.
// Only Mindbody's checkout screen can start that reader (its developer documentation has no call for it, checked 28 Dec 2026).
// So reception rings up the single entry there, and this server watches the person's profile until the entry appears.
export function mindbodyReader(env) {
  const entries = async (client) => { const r = await mb(env, '/client/clientservices' + query({ clientId: client, limit: 200, showActiveOnly: false })); return r.ok ? r.data.ClientServices || [] : null; };
  const status = async (after, o) => { const all = await entries(o.client); return all && all.some((s) => String(s.ProductId) === String(env.MB_SERVICE_ID) && Number(s.Id) > Number(after)) ? 'paid' : 'waiting'; };
  return { desk: true, late: 20 * MINUTE, status, ask: async () => true, about: async () => ({ label: 'Mindbody', online: true }),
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
    return { ok: false, status: r.status, code: e.Code || String(r.status), message: e.Message || '' };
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
// Mindbody sends the waiver's bullets, curly quotes and degree signs as HTML codes. A code that isn't known stays as it came.
const LETTERS = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", bull: '\u2022', middot: '\u00b7', deg: '\u00b0', rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026' };
const letter = (all, code) => { if (code[0] !== '#') return LETTERS[code] || all; const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1)); return n > 31 && n < 0x110000 ? String.fromCodePoint(n) : all; };
async function waiver(env) {
  const r = await mb(env, '/site/liabilitywaiver');   // NOT SEEN YET: the exact shape of the real answer, so both forms are read
  const d = r.ok ? r.data : {}, w = d.LiabilityWaiver && typeof d.LiabilityWaiver === 'object' ? d.LiabilityWaiver : d;
  const text = String(w.LiabilityWaiver || w.Text || w.Content || '').replace(/<(br|\/p|\/li|\/h\d)[^>]*>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&(#x?[\da-f]+|\w+);/gi, letter).trim();
  return text ? { text, version: w.ModifiedDateTime || '' } : null;
}

// ---------- the order: a profile, then a photo. No money yet ----------
const text = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);
const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}]/gu, '');
const reception = (reason) => { console.log('order to reception', reason); return json({ result: 'reception' }); };
const typedIn = (body) => ({ firstName: text(body.firstName, 50), lastName: text(body.lastName, 50), email: text(body.email, 120).toLowerCase() });
const typedOk = (p) => plain(p.firstName) && plain(p.lastName) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email);
// The email decides (Matt, 28 Dec 2026: "the email's the important one"). One profile with that email is theirs, whatever name they
// type. If several share it, the name picks which. A typed email doesn't prove who they are, so nothing on that profile is changed or
// shown: it only gets the entry. The same person with two profiles gets it on the active one, then the newest.
// The same last name and email, and a first name that's the short form of the other: Matt and Matthew, Sam and Samantha, Mary and Mary Anne.
const sameFirst = (a, b) => { const [x, y] = [plain(a), plain(b)].sort((m, n) => m.length - n.length); return x.length >= 3 && y.startsWith(x); };
async function onFile(env, p) {
  const mail = await mb(env, '/client/clients' + query({ searchText: p.email, limit: 50, includeInactive: true })); if (!mail.ok) return { down: true };
  const same = (mail.data.Clients || []).filter((c) => String(c.Email || '').trim().toLowerCase() === p.email); if (!same.length) return {};
  const exact = same.filter((c) => plain(c.FirstName) === plain(p.firstName) && plain(c.LastName) === plain(p.lastName)), near = same.filter((c) => sameFirst(c.FirstName, p.firstName) && plain(c.LastName) === plain(p.lastName));
  // A short name only counts when it can mean one person: a family can share an email.
  const fits = same.length === 1 ? same : exact.length ? exact : new Set(near.map((c) => plain(c.FirstName))).size === 1 ? near : [];
  if (!fits.length) { console.log('email on several profiles, none with that name'); return { otherName: true }; }
  return { id: fits.sort((x, y) => Number(y.Active !== false) - Number(x.Active !== false) || (Number(y.UniqueId || y.Id) || 0) - (Number(x.UniqueId || x.Id) || 0))[0].Id };
}
// Asked before the photo, so nobody takes one and is then sent back to fix their name.
async function who(env, body) { const p = typedIn(body); if (!typedOk(p)) return json({ error: 'bad_input' }, 400); return json((await onFile(env, p)).otherName ? { error: 'other_name' } : { ok: true }); }

// ---------- the photo rules: one person, face showing, no glasses, no hat ----------
// Cloudflare's own AI looks at a small copy of the photo and forgets it. Head coverings worn for faith are never asked to come off.
// If the check can't run, the sale goes on: reception sees the person anyway.
const AI_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct', AI_WAIT = 12000;
const ASK_PHOTO = `Look at this photo and answer these 5 questions, one short line each, numbered 1 to 5. No other words.
1. How many people's faces are clearly visible? Ignore tiny or blurry people far behind. A number only.
2. Is the person's face visible, not hidden by a mask, a hand or hair? yes or no.
3. What is worn over their eyes? Choose one: nothing, clear glasses, sunglasses.
4. What is on top of their head? For example: short hair, long hair, bald, baseball cap, beanie, sun hat, headscarf, turban.
5. Are they wearing a hat, cap, beanie, visor or hood? yes or no.`;
export function photoRule(said) {
  const line = (n) => ((String(said).match(new RegExp('(?:^|\\n)\\W*' + n + '\\s*[.):-]\\s*([^\\n]*)')) || [])[1] || '').toLowerCase(), people = parseInt(line(1), 10), eyes = line(3), head = line(4);
  if (people > 1) return 'Only you should be in the photo. Try again with no one else in the shot.';
  if (/sunglass|shades|tinted|goggle/.test(eyes)) return 'Please take off your sunglasses and try again.';
  if (/glasses|spectacle/.test(eyes) && !/\bno\b/.test(eyes)) return 'Please take off your glasses and try again.';
  if (/\b(hat|cap|beanie|beret|helmet|hood|bandana|visor)\b/.test(head) && !/scarf|hijab|turban|veil|kippah|yarmulke|skullcap|skull cap|\bno\b|nothing/.test(head) && !/^\W*no/.test(line(5))) return 'Please take off your hat and try again.';
  if (people === 0 || /^\W*no/.test(line(2))) return 'We can\u2019t see your face clearly. Look at the camera, in good light.';
  return '';
}
export async function lookAt(env, b64) {
  const r = await env.AI.run(AI_MODEL, { messages: [{ role: 'user', content: [{ type: 'text', text: ASK_PHOTO }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } }] }], max_tokens: 60, temperature: 0 }), said = String((r && (r.response || r.answer)) || '');
  return { rule: photoRule(said), said, used: r && r.usage };
}
async function photo(env, body) {
  const b64 = String(body.photo || '').replace(/^data:image\/jpeg;base64,/, ''); if (b64.length < 1000 || b64.length > 600000 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return json({ error: 'bad_input' }, 400);
  if (!env.AI) return json({ ok: true });
  try { const got = await Promise.race([lookAt(env, b64), new Promise((_, no) => setTimeout(() => no(new Error('slow')), AI_WAIT))]); return json(got.rule ? { ok: false, reason: got.rule } : { ok: true }); }
  catch (e) { console.log('photo not checked', String(e && e.message).slice(0, 80)); return json({ ok: true }); }
}

async function order(env, body) {
  const p = typedIn(body); if (!typedOk(p)) return json({ error: 'bad_input' }, 400);
  if (body.agreed !== true) return json({ error: 'not_agreed' }, 400);
  const price = await priceNow(env); if (!price) return reception('no price');

  const found = await onFile(env, p); if (found.down) return reception('mindbody down');
  if (found.otherName) return json({ error: 'other_name' });
  let id = found.id, fresh = false;
  if (!id) {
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
  return json({ result: 'pay', how: card(env).desk ? 'desk' : card(env).phone ? 'phone' : 'reader', price, photoSaved, ticket: await ticket(env, orderId), ...(card(env).desk ? { link: '/pay?o=' + await phoneCode(env, orderId) } : {}) });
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
  if (o.step === 'charging') return json({ state: o.at > sec() - SAVING_LIMIT ? 'waiting' : 'unsure' });
  return json({ state: o.step === 'done' ? 'welcome' : o.step === 'ended' ? 'cancelled' : o.step === 'saving' && o.at > sec() - SAVING_LIMIT ? 'waiting' : 'paid_see_reception' });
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
// ---------- a typed card, sent straight on to Mindbody ----------
const digits = (v) => String(v || '').replace(/\D/g, '');
const luhn = (n) => { let sum = 0; for (let i = 0; i < n.length; i++) { let d = Number(n[n.length - 1 - i]); if (i % 2) { d *= 2; if (d > 9) d -= 9; } sum += d; } return sum % 10 === 0; };
function readCard(b) {
  const number = digits(b.number), when = digits(b.expiry), month = when.slice(0, 2), year = '20' + when.slice(-2), cvv = digits(b.cvv), name = text(b.name, 60);
  const last = new Date(Date.UTC(Number(year), Number(month), 1)).getTime() + 14 * 3600000;
  if (number.length < 13 || number.length > 19 || !luhn(number) || when.length !== 4 || !/^(0[1-9]|1[0-2])$/.test(month) || last < Date.now() || cvv.length < 3 || cvv.length > 4 || !name) return null;
  return { CreditCardNumber: number, ExpMonth: month, ExpYear: year, CVV: cvv, BillingName: name, SaveInfo: false };
}
const entry = (env) => [{ Item: { Type: 'Service', Metadata: { Id: Number(env.MB_SERVICE_ID) } }, Quantity: 1 }];
async function typed(env, o, body) {
  if (!card(env).desk) return json({ error: 'not_found' }, 404);
  const c = readCard(body); if (!c) return json({ error: 'bad_card' }, 400);
  if (o.step !== 'paying' || await card(env).status(o.pay_id, o) === 'paid') return paid(env, o);
  if (!await store(env).move(o.id, 'paying', 'charging')) return json({ state: 'waiting' });   // only one charge at a time
  const sale = await mb(env, '/sale/checkoutshoppingcart', { ClientId: o.client, LocationId: Number(env.MB_LOCATION_ID), Test: false, InStore: false, SendEmail: true, Items: entry(env), Payments: [{ Type: 'CreditCard', Metadata: { Amount: o.cents / 100, ...c } }] });
  // A plain no from Mindbody is a no. Anything else might have charged the card, so the profile is asked, and it's never called "not charged".
  const no = !sale.ok && (sale.code === 'login' || (sale.status >= 400 && sale.status < 500));
  if (!sale.ok && !no && await card(env).status(o.pay_id, o) !== 'paid') { console.log('CARD NOT SURE', o.id, o.client); return json({ state: 'unsure' }); }
  await store(env).move(o.id, 'charging', 'paying'); return json({ state: no ? 'declined' : await record(env, o, true) });
}

// ---------- the customer's own phone: Apple Pay or Google Pay on Mindbody's own payment page ----------
const WALLETS = { apple: 'applepay', google: 'googlepay' };
function firstLink(o) { let got = null; (function walk(x) { if (got || !x || typeof x !== 'object') return; for (const [k, v] of Object.entries(x)) { if (typeof v === 'string' && /^https:\/\//.test(v) && /url|redirect|link/i.test(k)) { got = v; return; } walk(v); } })(o); return got; }
async function phoneStart(request, env, body) {
  const id = await readPhoneCode(env, body.o), o = id && await store(env).get(id), want = WALLETS[body.method];
  if (!o || !want || !card(env).desk) return json({ state: 'expired' }, 400);
  if (o.step === 'done' || o.step === 'saving' || (o.step === 'paying' && await card(env).status(o.pay_id, o) === 'paid')) return json({ state: 'paid' });
  if (o.step !== 'paying') return json({ state: 'expired' }, 400);
  const ways = await mb(env, '/sale/alternativepaymentmethods?ClientId=' + encodeURIComponent(o.client)); if (!ways.ok) return json({ state: 'down' }, 502);
  const list = Array.isArray(ways.data) ? ways.data : ways.data.AlternativePaymentMethods || ways.data.PaymentMethods || [];
  const way = list.find((m) => String(m.Name || m.DisplayName || m.Type || '').toLowerCase().replace(/[^a-z]/g, '').includes(want)); if (!way) return json({ state: 'off' });
  const go = await mb(env, '/sale/initiatecheckoutshoppingcart', { ClientId: o.client, LocationId: Number(env.MB_LOCATION_ID), Test: false, InStore: false, EnforceSoldOnline: true, SendEmail: true, Items: entry(env),
    Payments: [{ PaymentMethodId: way.Id ?? way.PaymentMethodId, Amount: o.cents / 100 }], PaymentAuthenticationCallbackUrl: new URL(request.url).origin + '/pay/return?o=' + encodeURIComponent(body.o) });
  const link = go.ok && firstLink(go.data); return link ? json({ go: link }) : json({ state: 'down' }, 502);
}
async function phoneReturn(url, env) {
  // An hour's grace: they may have started just before the code ran out, and the money may already have moved.
  const id = await readPhoneCode(env, url.searchParams.get('o'), 60 * MINUTE), o = id && await store(env).get(id); if (!o) return 'expired';
  const access = ['paymentAccessToken', 'AccessToken', 'accessToken', 'access_token'].map((k) => url.searchParams.get(k)).find(Boolean);
  const there = async () => o.step === 'done' || o.step === 'saving' || await card(env).status(o.pay_id, o) === 'paid';
  if (!access) return await there() ? 'paid' : 'stopped';
  for (let i = 0; i < 12; i++) {   // the page can send them back a few seconds before Mindbody has the money
    const r = await mb(env, '/sale/completecheckoutshoppingcart', { ClientId: o.client, AccessToken: access, Test: false }); if (r.ok) return 'paid';
    if (/already (been )?(processed|completed)/i.test(r.message || '')) return 'paid';
    if (!/not succeeded yet|UnsuccessfulPaymentStatus|already in progress/i.test((r.message || '') + r.code)) break;
    await new Promise((ok) => setTimeout(ok, env.RETRY_MS ?? 3000));
  }
  if (await there()) return 'paid'; console.log('PHONE PAYMENT NOT SURE', o.id, o.client); return 'unsure';
}
const PHONE_WORDS = { paid: ['ok', 'You\u2019ve paid', 'Look at the screen at the desk. It lets you in. If it has gone back to the start, show this to reception.'],
  stopped: ['', 'That didn\u2019t finish', 'You can try again, or type your card on the screen at the desk.'],
  unsure: ['desk', 'Please see reception', 'We can\u2019t tell yet if that payment went through. Don\u2019t pay again until reception has checked.'],
  expired: ['desk', 'This code has run out', 'Start again on the screen at the desk.'] };
export const PHONE_CSS = "*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;background:#000;color:#fff;font:18px/1.45 'Helvetica Neue',Helvetica,Arial,sans-serif;padding:24px 20px;display:flex;flex-direction:column}body.ok{background:#0f8a43}body.desk{background:#333}b.brand{letter-spacing:.3em;font-size:14px}main{margin:auto 0;display:flex;flex-direction:column;gap:12px}h1{font-size:34px;line-height:1.1;margin:0}strong{font-size:88px;line-height:1;letter-spacing:-.05em}p{margin:0;color:#ddd}.ok p,.desk p{color:#fff}button{font:inherit;font-weight:700;border:0;border-radius:14px;min-height:60px;padding:14px;width:100%;background:#fff;color:#000}button:disabled{opacity:.45}[hidden]{display:none!important}";
const html = (inner, look = '', script = '') => new Response(`<!DOCTYPE html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Beachouse single entry</title><style>${PHONE_CSS}</style></head><body class="${look}"><b class="brand">BEACHOUSE</b><main>${inner}</main>${script ? '<script>' + script + '</script>' : ''}</body></html>`,
  { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff' } });
const phoneEnd = (what, again = '') => { const [look, head, words] = PHONE_WORDS[what]; return html(`<h1>${head}</h1><p>${words}</p>${again}`, look); };
// An iPhone is offered Apple Pay, an Android phone Google Pay, and anything else both.
export const PHONE_SCRIPT = `const ua=navigator.userAgent,show=/Android/.test(ua)?['google']:/iPhone|iPad|Macintosh/.test(ua)?['apple']:['apple','google'],all=[...document.querySelectorAll('button')],msg=document.getElementById('msg');all.forEach(b=>{b.hidden=!show.includes(b.dataset.m);b.onclick=async()=>{all.forEach(x=>x.disabled=true);msg.textContent='Opening the payment page';let r;try{r=await(await fetch(START,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({o:new URLSearchParams(location.search).get('o'),method:b.dataset.m})})).json()}catch{r={}}
if(r.go)return location.href=r.go;msg.textContent=r.state==='paid'?'This is already paid. Look at the screen at the desk.':r.state==='expired'?'This code has run out. Start again on the screen at the desk.':'That isn\u2019t working right now. You haven\u2019t been charged. Type your card on the screen at the desk, or see reception.';if(r.state!=='paid'&&r.state!=='expired')all.forEach(x=>x.disabled=false)}});addEventListener('pageshow',e=>{if(e.persisted)location.reload()});`;
const payPage = (price, start) => html(`<h1>Single entry</h1><strong>${price}</strong><button type="button" data-m="apple">Pay with Apple Pay</button><button type="button" data-m="google">Pay with Google Pay</button><p id="msg" role="status"></p>`, '', PHONE_SCRIPT.replace('START', JSON.stringify(start)));
export async function handlePhone(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (path === '/pay/start' && request.method === 'POST') return phoneStart(request, env, await request.json().catch(() => ({})) || {});
  if (path === '/pay/return') { const what = await phoneReturn(url, env); return phoneEnd(what, what === 'stopped' ? `<button type="button" onclick="location.href='/pay?o=${encodeURIComponent(url.searchParams.get('o'))}'">Try again</button>` : ''); }
  if (path !== '/pay') return new Response('Not found', { status: 404 });
  const id = await readPhoneCode(env, url.searchParams.get('o')), o = id && await store(env).get(id); if (!o) return phoneEnd('expired');
  if (o.step === 'done' || o.step === 'saving') return phoneEnd('paid');
  return o.step === 'paying' ? payPage('$' + (o.cents % 100 ? (o.cents / 100).toFixed(2) : o.cents / 100), '/pay/start') : phoneEnd(o.step === 'charging' ? 'unsure' : 'expired');
}

// ---------- the owners' demo: a phone can scan and "pay", and the iPad sees it. Only a random code is kept, for 20 minutes ----------
async function demo(request, env) {
  const url = new URL(request.url), code = url.searchParams.get('o') || '', ok = /^[0-9a-f]{32}$/.test(code), name = 'demo-' + code;
  if (!ok || !env.BUY_DB) return new Response('Not found', { status: 404 });
  const run = (sql, ...a) => env.BUY_DB.prepare(sql).bind(...a);
  if (url.pathname === '/demo/seen') return json({ paid: !!await run('SELECT 1 AS x FROM settings WHERE name = ? AND until > ?', name, sec()).first() });
  if (url.pathname === '/demo/start' && request.method === 'POST') {
    await run("DELETE FROM settings WHERE name LIKE 'demo-%' AND until < ?", sec()).run();
    await run("INSERT OR IGNORE INTO settings (name, value, until) SELECT ?, '', ? WHERE (SELECT COUNT(*) FROM settings WHERE name LIKE 'demo-%') < 500", name, sec() + 20 * MINUTE).run();
    return json({ go: '/demo/paid?o=' + code });
  }
  if (url.pathname === '/demo/paid') return phoneEnd('paid', '<p>Demo: no real payment was made.</p>');
  return html('<h1>Single entry</h1><strong>$45</strong><button type="button" data-m="apple">Pay with Apple Pay</button><button type="button" data-m="google">Pay with Google Pay</button><p>Demo: no real payment. In the real app, the double click for Apple Pay comes next.</p><p id="msg" role="status"></p>', '', PHONE_SCRIPT.replace('START', JSON.stringify('/demo/start?o=' + code)));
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
const ready = (env) => ['MB_API_KEY', 'MB_STAFF_USERNAME', 'MB_STAFF_PASSWORD', 'BUY_KEY', 'MB_SERVICE_ID', 'MB_LOCATION_ID', ...(NEEDS[env.READER] || []).filter((k) => !env.PAY || k === 'MB_PAY_METHOD_ID')].every((k) => env[k]) && !!(env.STORE || env.BUY_DB);
export async function handleBuy(request, env) {
  const route = new URL(request.url).pathname.replace(/^\/api\/buy\/?/, '').replace(/\/$/, '');
  if (!ready(env)) return json({ error: 'not_configured' }, 503);
  if (!sameText(request.headers.get('x-buy-key') || '', env.BUY_KEY)) return json({ error: 'bad_key' }, 401);
  if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
  const body = await request.json().catch(() => ({})) || {};
  if (route === 'price') { const [price, w] = await Promise.all([priceNow(env), waiver(env)]); return price && w ? json({ price, waiver: w }) : json({ error: 'mindbody' }, 502); }
  if (route === 'check') return check(env);
  if (route === 'who') return who(env, body);
  if (route === 'photo') return photo(env, body);
  if (route === 'order') return order(env, body);
  const step = { pay, paid, cancel, card: (e, o) => typed(e, o, body) }[route]; if (!step) return json({ error: 'not_found' }, 404);
  const id = await readTicket(env, body.ticket), o = id && await store(env).get(id);
  if (o) { o.txn = /^[\w-]{6,192}$/.test(body.txn || '') ? body.txn : ''; o.said = body.said === 'cancelled' ? 'cancelled' : ''; }
  return o ? step(env, o) : json({ error: 'expired' }, 400);
}

const FILES = {};

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname.startsWith('/api/buy')) { try { return await handleBuy(request, env); } catch (e) { console.log('buy', e && e.message); return json({ error: 'server' }, 500); } }
    const path = new URL(request.url).pathname;
    if (path === '/pay' || path.startsWith('/pay/')) { try { return ready(env) ? await handlePhone(request, env) : phoneEnd('expired'); } catch (e) { console.log('phone', e && e.message); return phoneEnd('unsure'); } }
    if (path.startsWith('/demo/')) return demo(request, env);
    if (env.ASSETS) return env.ASSETS.fetch(request);
    const file = FILES[path === '/' ? '/index.html' : path];   // the one-file version made by build-worker.mjs
    return file ? new Response(file[1], { headers: { 'content-type': file[0], 'cache-control': 'no-cache', 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } }) : new Response('Not found', { status: 404 });
  },
  scheduled: (event, env, ctx) => ctx.waitUntil(tidy(env))
};
