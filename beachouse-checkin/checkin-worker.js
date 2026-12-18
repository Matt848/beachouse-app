// Cloudflare Worker for the Beachouse Check-in iPad (route: app.beachousebondi.com/api/kiosk/*).
// The iPad never holds Mindbody keys. It sends only a Mindbody client ID and gets back
// "OK / no membership / owing". No face data is ever sent here.
//
// Secrets (Cloudflare > Workers > this worker > Settings > Variables, type "Secret"):
//   MB_API_KEY         same Mindbody API key the website uses
//   MB_STAFF_USERNAME  a Mindbody staff login that can view clients (make a "Check-in iPad" staff member)
//   MB_STAFF_PASSWORD  that staff member's password
//   KIOSK_KEY          any long random text; typed once into the iPad's setup screen
// Vars: MB_SITE_ID = 5737058. KV binding: KIOSK_KV (caches the staff token for 6 days).
//
// Routes (all need header  x-kiosk-key: <KIOSK_KEY>):
//   GET /api/kiosk/ping                -> { ok: true } when keys work
//   GET /api/kiosk/status?clientId=ID  -> { ok, reason, name, plan }   reason: active | no_membership | owing
//   GET /api/kiosk/search?q=TEXT       -> { clients: [{ id, name, hint, hasPhoto }] }   staff enrolment search
//   GET /api/kiosk/photo?clientId=ID   -> the member's Mindbody profile photo (to check the scan is the right person)

const MB_API = 'https://api.mindbodyonline.com/public/v6';
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'content-type, x-kiosk-key' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });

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
  if (!env.KIOSK_KEY || !env.MB_API_KEY || !env.MB_STAFF_USERNAME) return json({ error: 'not_configured' }, 503);
  if (!sameText(request.headers.get('x-kiosk-key') || '', env.KIOSK_KEY)) return json({ error: 'bad_key' }, 401);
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

// Run on its own: a separate worker whose route is app.beachousebondi.com/api/kiosk/*
export default { fetch: (request, env) => handleKiosk(request, env, new URL(request.url)) };
