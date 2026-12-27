// Cloudflare Worker for the Beachouse buy app (planned name "beachouse-buy"). NOT LIVE YET.
// Sells one thing at the desk: a single entry. Buy now > name and email > photo > pay > welcome.
// The face check-in app is separate, with its own server. This one doesn't touch it.
//
// SETTINGS
//   Secrets: MB_API_KEY, MB_STAFF_USERNAME, MB_STAFF_PASSWORD   the Mindbody login this server uses
//            BUY_KEY    long random text, typed once into the desk device
//            SIGN_KEY   long random text, signs the short-lived order tickets
//   Plain:   MB_SITE_ID = 5737058, MB_SERVICE_ID = 100333 (Beachouse Gym | Single Entry), MB_LOCATION_ID = 98 (the one the website sells from),
//            MB_PAY_METHOD_ID = the payment type in Mindbody that desk card sales are recorded under
//   KV binding: BUY_KV (Mindbody login token, orders)
//   PAY      the card reader. NOT CHOSEN YET, so there is no real one here, only the pretend one in the demo.
//            It has to offer: start(orderId, cents) > id, status(id) > 'waiting' | 'paid' | 'declined', cancel(id).
//            This server never sees a card number.
//
// ADDRESSES (all POST /api/buy/... with the header x-buy-key)
//   price   { price, waiver }                                  read live from Mindbody
//   order   { firstName, lastName, email, agreed, waiverVersion, photo? } > { result: 'pay', ticket } | { result: 'reception' }
//   pay     { ticket } > { state: 'waiting' }                  asks the reader for the card
//   paid    { ticket } > { state: 'waiting' | 'declined' | 'welcome' | 'paid_see_reception' }
//   cancel  { ticket } > { state: 'cancelled' } or, if the card had already gone through, the same answer as paid

const MB_API = 'https://api.mindbodyonline.com/public/v6';
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const MINUTE = 60, DAY = 86400;
const MAX_PHOTO = 3000000;          // letters of base64, about 2.2 MB. Mindbody's own limit is 4 MB

// ---------- signing ----------
const enc = new TextEncoder();
async function hmac(env, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SIGN_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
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

// ---------- Mindbody ----------
const siteOf = (env) => String(env.MB_SITE_ID || '5737058');
const go = (env, url, init) => (env.FETCH || fetch)(url, init);
async function staffToken(env, force = false) {
  if (!force) { const t = await env.BUY_KV.get('staff-token'); if (t) return t; }
  const r = await go(env, MB_API + '/usertoken/issue', { method: 'POST', headers: { 'Api-Key': env.MB_API_KEY, SiteId: siteOf(env), 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ Username: env.MB_STAFF_USERNAME, Password: env.MB_STAFF_PASSWORD }) });
  if (!r.ok) { console.log('mb token', r.status); return null; }
  const t = (await r.json()).AccessToken; if (t) await env.BUY_KV.put('staff-token', t, { expirationTtl: 6 * DAY });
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
  await save(env, orderId, { clientId: String(id), cents: Math.round(price * 100), step: 'new' });
  return json({ result: 'pay', price, photoSaved, ticket: await ticket(env, orderId) });
}
const save = (env, id, o) => env.BUY_KV.put('order:' + id, JSON.stringify(o), { expirationTtl: 2 * DAY });

// ---------- paying. Each order can be charged once and recorded once ----------
async function pay(env, id, o) {
  if (o.step === 'done' || o.step === 'stuck') return paid(env, id, o);
  if (o.payId) { const now = await env.PAY.status(o.payId); if (now !== 'declined') return paid(env, id, o); }   // one card request at a time
  const payId = await env.PAY.start(id, o.cents); await save(env, id, { ...o, payId, step: 'paying' });
  return json({ state: 'waiting' });
}
async function paid(env, id, o) {
  if (o.step === 'done') return json({ state: 'welcome' });
  if (o.step === 'stuck' || o.step === 'saving') return json({ state: 'paid_see_reception' });   // never record a sale twice
  if (!o.payId) return json({ error: 'not_started' }, 400);
  const now = await env.PAY.status(o.payId); if (now !== 'paid') return json({ state: now });
  await save(env, id, { ...o, step: 'saving' });
  const amount = o.cents / 100;
  const sale = await mb(env, '/sale/checkoutshoppingcart', { ClientId: o.clientId, LocationId: Number(env.MB_LOCATION_ID), Test: false, InStore: true, SendEmail: true,
    Items: [{ Item: { Type: 'Service', Metadata: { Id: Number(env.MB_SERVICE_ID) } }, Quantity: 1 }], Payments: [{ Type: 'Custom', Metadata: { Amount: amount, Id: Number(env.MB_PAY_METHOD_ID) } }] });
  if (!sale.ok) { console.log('PAID BUT NOT SAVED', id, o.clientId); await save(env, id, { ...o, step: 'stuck' }); return json({ state: 'paid_see_reception' }); }
  // They walk straight in, so the entry is used now. That's what stops it being used a second time.
  const visit = await mb(env, '/client/addarrival', { ClientId: o.clientId, LocationId: Number(env.MB_LOCATION_ID), Test: false });
  if (!visit.ok || visit.data.ArrivalAdded === false) console.log('visit not saved', id, o.clientId);
  await save(env, id, { ...o, step: 'done' });
  return json({ state: 'welcome' });
}
async function cancel(env, id, o) {
  if (!o.payId) return json({ state: 'cancelled' });
  await env.PAY.cancel(o.payId);
  return (await env.PAY.status(o.payId)) === 'paid' || o.step === 'done' ? paid(env, id, o) : json({ state: 'cancelled' });
}

export async function handleBuy(request, env) {
  const route = new URL(request.url).pathname.replace(/^\/api\/buy\/?/, '').replace(/\/$/, '');
  if (['MB_API_KEY', 'MB_STAFF_USERNAME', 'MB_STAFF_PASSWORD', 'BUY_KEY', 'SIGN_KEY', 'MB_SERVICE_ID', 'MB_LOCATION_ID', 'MB_PAY_METHOD_ID', 'BUY_KV', 'PAY'].some((k) => !env[k])) return json({ error: 'not_configured' }, 503);
  if (!sameText(request.headers.get('x-buy-key') || '', env.BUY_KEY)) return json({ error: 'bad_key' }, 401);
  if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
  const body = await request.json().catch(() => ({})) || {};
  if (route === 'price') { const [price, w] = await Promise.all([priceNow(env), waiver(env)]); return price && w ? json({ price, waiver: w }) : json({ error: 'mindbody' }, 502); }
  if (route === 'order') return order(env, body);
  const step = { pay, paid, cancel }[route]; if (!step) return json({ error: 'not_found' }, 404);
  const id = await readTicket(env, body.ticket), o = id && await env.BUY_KV.get('order:' + id, 'json');
  return o ? step(env, id, o) : json({ error: 'expired' }, 400);
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname.startsWith('/api/buy')) { try { return await handleBuy(request, env); } catch (e) { console.log('buy', e && e.message); return json({ error: 'server' }, 500); } }
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  }
};
