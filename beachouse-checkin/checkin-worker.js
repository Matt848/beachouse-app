// Cloudflare Worker for the Beachouse Check-in iPad (worker "beachouse-checkin": https://beachouse-checkin.matty-462.workers.dev/api/kiosk/*).
// The iPad never holds Mindbody keys. It sends only a Mindbody client ID and gets back
// "OK / no membership / owing". No face data is ever sent here.
//
// Secrets (Cloudflare > Workers > this worker > Settings > Variables, type "Secret"):
//   MB_API_KEY         same Mindbody API key the website uses
//   MB_STAFF_USERNAME  a Mindbody staff login that can view clients (make a "Check-in iPad" staff member)
//   MB_STAFF_PASSWORD  that staff member's password
//   KIOSK_KEY          any long random text; typed once into the iPad's setup screen
// App Review demo: typing the kiosk key  app-review-demo  on the iPad makes the app use two made-up
// demo members. It never touches Mindbody, so it isn't a secret. Set var REVIEW_DEMO = off to disable it.
// Vars: MB_SITE_ID = 5737058. KV binding: KIOSK_KV (caches the staff token for 6 days).
//
// Public page (no key): GET /api/kiosk/privacy  -> the app's privacy policy (App Store needs a public URL)
// Routes (all need header  x-kiosk-key: <KIOSK_KEY>):
//   GET /api/kiosk/ping                -> { ok: true } when keys work
//   GET /api/kiosk/status?clientId=ID  -> { ok, reason, name, plan }   reason: active | no_membership | owing
//   GET /api/kiosk/search?q=TEXT       -> { clients: [{ id, name, hint, hasPhoto }] }   staff enrolment search
//   GET /api/kiosk/photo?clientId=ID   -> the member's Mindbody profile photo (to check the scan is the right person)

const MB_API = 'https://api.mindbodyonline.com/public/v6';
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'content-type, x-kiosk-key' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });

const PRIVACY = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Beachouse Check-in privacy policy</title><style>body{font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.55;color:#111}h1{font-size:28px}h2{font-size:19px;margin-top:28px}</style></head><body>
<h1>Beachouse Check-in privacy policy</h1>
<p>Beachouse Check-in is the iPad app at the Beachouse gym front desk in Bondi. Members can choose to check in with their face instead of at the desk. This page explains what the app keeps and why.</p>
<h2>It's optional</h2><p>Face check-in is only set up for a member who agrees on the iPad after reading what it does. Members who say no check in at the desk as before.</p>
<h2>What is kept</h2><p>When a member agrees, the iPad turns a few camera frames into a set of numbers that describe their face (a face template). The app keeps that template, the member's first name and their Mindbody member number. It does not keep photos or video. The camera picture is only used on the iPad while the screen is open and is never saved or sent anywhere.</p>
<h2>Where it is kept</h2><p>Face templates are stored only on the front desk iPad. They are not sent to Mindbody, Beachouse's servers, Apple or anyone else, and they are not used for any other purpose.</p>
<h2>What is sent</h2><p>At check-in the iPad sends only the member's Mindbody member number to Beachouse's own server, which asks Mindbody whether the membership is active and whether the account is up to date. When staff set up a new member, the app may load that member's existing Mindbody profile photo once, to check the right person was chosen. That photo is not stored.</p>
<h2>How long</h2><p>A template is deleted automatically if the member doesn't check in for 12 months. A member can ask reception to delete it at any time, and staff can delete it straight away from the app.</p>
<h2>Questions</h2><p>Ask at the Beachouse reception desk in Bondi.</p>
</body></html>`;

// Made-up members for Apple's App Review. Never real people, never sent to Mindbody.
const DEMO = { 'demo-1': { name: 'Alex', plan: 'Demo membership', reason: 'active' }, 'demo-2': { name: 'Jordan', plan: '', reason: 'owing' } };
function demo(route, id, url) {
  if (route === 'ping') return json({ ok: true, demo: true });
  if (route === 'status') { const d = DEMO[id]; return d ? json({ ok: d.reason === 'active', reason: d.reason, name: d.name, plan: d.plan }) : json({ error: 'not_found' }, 404); }
  if (route === 'search') return json({ clients: Object.entries(DEMO).map(([cid, d]) => ({ id: cid, name: d.name + ' (demo)', hint: d.reason === 'active' ? 'demo, active' : 'demo, owes money', hasPhoto: false })) });
  return json({ error: 'not_found' }, 404);
}

function sameText(a, b) {   // constant-time compare for the kiosk key
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function staffToken(env, site, force = false) {
  if (!force && env.KIOSK_KV) { const t = await env.KIOSK_KV.get('staff-token'); if (t) return t; }
  const r = await fetch(MB_API + '/usertoken/issue', { method: 'POST',
    headers: { 'Api-Key': env.MB_API_KEY, 'SiteId': site, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ Username: env.MB_STAFF_USERNAME, Password: env.MB_STAFF_PASSWORD }) });
  if (!r.ok) { console.log('mb token', r.status, await r.text()); return null; }
  const t = (await r.json()).AccessToken;
  if (t && env.KIOSK_KV) await env.KIOSK_KV.put('staff-token', t, { expirationTtl: 6 * 24 * 3600 });
  return t;
}

async function mb(env, site, path, raw = false) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const tok = await staffToken(env, site, attempt > 0);
    if (!tok) return null;
    const r = await fetch(MB_API + path, { headers: { 'Api-Key': env.MB_API_KEY, 'SiteId': site, 'Authorization': tok, accept: 'application/json' } });
    if (r.status === 401 && attempt === 0) continue;   // token expired: get a new one once
    if (!r.ok) { console.log('mb api', path, r.status, await r.text()); return null; }
    return raw ? r : r.json();
  }
  return null;
}

export async function handleKiosk(request, env, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (url.pathname.replace(/\/$/, '') === '/api/kiosk/privacy')
    return new Response(PRIVACY, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
  const given = request.headers.get('x-kiosk-key') || '';
  if (env.REVIEW_DEMO !== 'off' && given === 'app-review-demo') {
    const r = url.pathname.replace(/^\/api\/kiosk\/?/, ''), cid = (url.searchParams.get('clientId') || '').trim();
    return demo(r, cid, url);
  }
  if (!env.KIOSK_KEY || !env.MB_API_KEY || !env.MB_STAFF_USERNAME) return json({ error: 'not_configured' }, 503);
  if (!sameText(given, env.KIOSK_KEY)) return json({ error: 'bad_key' }, 401);
  const site = String(env.MB_SITE_ID || '5737058');
  const route = url.pathname.replace(/^\/api\/kiosk\/?/, '');
  const id = (url.searchParams.get('clientId') || '').trim();
  const idOk = /^[A-Za-z0-9_-]{1,40}$/.test(id);

  if (route === 'ping') return (await staffToken(env, site)) ? json({ ok: true }) : json({ error: 'mindbody_login_failed' }, 502);

  if (route === 'status') {
    if (!idOk) return json({ error: 'bad_client' }, 400);
    const q = encodeURIComponent(id);
    const [cl, mem, con] = await Promise.all([
      mb(env, site, '/client/clients?ClientIds=' + q),
      mb(env, site, '/client/activeclientmemberships?ClientId=' + q),
      mb(env, site, '/client/clientcontracts?ClientId=' + q)]);
    if (!cl) return json({ error: 'mindbody_unavailable' }, 502);
    const c = (cl.Clients || [])[0];
    if (!c) return json({ error: 'not_found' }, 404);
    const now = new Date();
    const m = mem && (mem.ClientMemberships || []).find(x => !x.ExpirationDate || new Date(x.ExpirationDate) >= now);
    const k = con && (con.Contracts || []).find(x => (!x.EndDate || new Date(x.EndDate) > now) && (!x.StartDate || new Date(x.StartDate) <= now));
    // Mindbody shows money owed as a negative account balance.
    const owing = typeof c.AccountBalance === 'number' && c.AccountBalance < 0;
    const active = !!(m || k);
    return json({ ok: active && !owing, reason: owing ? 'owing' : active ? 'active' : 'no_membership',
      name: c.FirstName || '', plan: (k && k.ContractName) || (m && m.Name) || '' });
  }

  if (route === 'search') {
    const text = (url.searchParams.get('q') || '').trim().slice(0, 60);
    if (text.length < 2) return json({ clients: [] });
    const r = await mb(env, site, '/client/clients?Limit=20&SearchText=' + encodeURIComponent(text));
    if (!r) return json({ error: 'mindbody_unavailable' }, 502);
    return json({ clients: (r.Clients || []).map(c => ({ id: c.Id, name: [c.FirstName, c.LastName].filter(Boolean).join(' '),
      // a hint so staff pick the right person: masked email and birth year only
      hint: [c.Email ? c.Email.replace(/^(.).*(@.*)$/, '$1***$2') : '', c.BirthDate ? 'born ' + String(c.BirthDate).slice(0, 4) : ''].filter(Boolean).join(' \u00b7 '),
      hasPhoto: !!c.PhotoUrl })) });
  }

  if (route === 'photo') {
    if (!idOk) return json({ error: 'bad_client' }, 400);
    const cl = await mb(env, site, '/client/clients?ClientIds=' + encodeURIComponent(id));
    const c = cl && (cl.Clients || [])[0];
    if (!c || !c.PhotoUrl) return json({ error: 'no_photo' }, 404);
    const p = new URL(c.PhotoUrl);
    if (p.protocol !== 'https:') return json({ error: 'no_photo' }, 404);
    const img = await fetch(p.toString());
    const type = img.headers.get('content-type') || '';
    if (!img.ok || !type.startsWith('image/')) return json({ error: 'no_photo' }, 404);
    return new Response(img.body, { headers: { 'content-type': type, 'cache-control': 'no-store', ...CORS } });
  }

  return json({ error: 'not_found' }, 404);
}

// Runs on its own as the worker "beachouse-checkin" (https://beachouse-checkin.matty-462.workers.dev).
export default { fetch: (request, env) => handleKiosk(request, env, new URL(request.url)) };
