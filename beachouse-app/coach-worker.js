// Cloudflare Worker for the Beachouse app: https://beachouse-app.matty-462.workers.dev (/api/coach, /api/mindbody, /api/clearlabs, /api/track, /api/busy)
// Keeps the Anthropic API key on the server. Set the secret with: wrangler secret put ANTHROPIC_API_KEY
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/track') return track(request, env);
    if (url.pathname.startsWith('/api/clearlabs/')) return clearlabs(request, env, url);
    if (url.pathname.startsWith('/api/mindbody/')) return mindbody(request, env, url);
    if (url.pathname === '/api/busy' || url.pathname === '/api/busy/checkin') return busy(request, env, url);
    if (url.pathname !== '/api/coach') return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: CORS });
    let body;
    try { body = await request.json(); } catch { return new Response('Bad request', { status: 400, headers: CORS }); }
    const messages = (body.messages || []).slice(-12).filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({ role: m.role, content: m.content.slice(0, 2000) }));
    if (!messages.length || messages[messages.length - 1].role !== 'user') return new Response('Bad request', { status: 400, headers: CORS });
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.COACH_MODEL || 'claude-haiku-4-5', max_tokens: 500, system: String(body.system || '').slice(0, 8000), messages })
    });
    if (!r.ok) return new Response(JSON.stringify({ error: 'coach_unavailable' }), { status: 502, headers: { ...CORS, 'content-type': 'application/json' } });
    const j = await r.json();
    const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    return new Response(JSON.stringify({ text }), { headers: { ...CORS, 'content-type': 'application/json' } });
  }
};

// First-party event log for the app (checkout clicks, shares) with the ad channel each member came from.
// Bind a KV namespace called TRACK_KV in wrangler.toml to keep the events; without it they only go to the Worker logs.
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
async function track(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: CORS });
  let ev;
  try { ev = JSON.parse((await request.text()).slice(0, 8000)); } catch { return new Response('Bad request', { status: 400, headers: CORS }); }
  const rec = { ...ev, received: new Date().toISOString(), country: request.cf && request.cf.country };
  const key = `ev:${rec.received}:${crypto.randomUUID()}`;
  if (env.TRACK_KV) await env.TRACK_KV.put(key, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 400 });
  else console.log('track', JSON.stringify(rec));
  return new Response(null, { status: 204, headers: CORS });
}

// ClearLabs blood testing (clearlabs.com.au). Half-built 19 Nov 2026 - endpoint paths and payloads to confirm with Quentin (ClearLabs dev lead).
// Secrets/bindings needed: CLEARLABS_API_KEY, CLEARLABS_WEBHOOK_SECRET (secrets); CLEARLABS_API_BASE, SUPABASE_URL, SUPABASE_KEY (vars); KV namespace CL_KV.
//   POST /api/clearlabs/order    {panel,name,dob,email,member} -> creates the order at ClearLabs, returns {payUrl} for the member to pay ClearLabs directly
//   POST /api/clearlabs/webhook  ClearLabs calls this when GP-reviewed results are ready -> stored per member in CL_KV
//   GET  /api/clearlabs/results?member=ID -> the app pulls that member's results
const CL_PANELS = { essentials: 'BEACHOUSE-ESSENTIALS', performance: 'BEACHOUSE-PERFORMANCE', full: 'BEACHOUSE-FULL' }; // Beachouse-branded panel codes from ClearLabs
async function clearlabs(request, env, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, 'access-control-allow-methods': 'GET, POST, OPTIONS' } });
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'content-type': 'application/json' } });
  const route = url.pathname.replace('/api/clearlabs/', '');
  if (route === 'order' && request.method === 'POST') {
    if (!env.CLEARLABS_API_KEY || !env.CLEARLABS_API_BASE) return json({ error: 'clearlabs_not_configured' }, 503);
    let b; try { b = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
    const panel = CL_PANELS[b.panel]; if (!panel || !b.name || !b.dob) return json({ error: 'bad_request' }, 400);
    const r = await fetch(env.CLEARLABS_API_BASE + '/orders', { method: 'POST',
      headers: { authorization: 'Bearer ' + env.CLEARLABS_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ panel, patient: { name: b.name, dob: b.dob, email: b.email }, external_ref: b.member, payment: 'patient_link' }) });
    if (!r.ok) return json({ error: 'clearlabs_error' }, 502);
    const o = await r.json();
    return json({ orderId: o.id, payUrl: o.payment_url || o.payUrl || null });
  }
  if (route === 'webhook' && request.method === 'POST') {
    if (!env.CLEARLABS_WEBHOOK_SECRET || request.headers.get('x-clearlabs-secret') !== env.CLEARLABS_WEBHOOK_SECRET) return json({ error: 'unauthorised' }, 401);
    let e; try { e = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
    const member = e.external_ref; if (!member || !env.CL_KV) return json({ ok: true });
    const key = 'res:' + member; const list = JSON.parse((await env.CL_KV.get(key)) || '[]');
    list.push({ date: (e.collected_at || e.date || new Date().toISOString()).slice(0, 10), markers: e.markers || {}, orderId: e.order_id });
    await env.CL_KV.put(key, JSON.stringify(list.slice(-20)));
    return json({ ok: true });
  }
  if (route === 'results' && request.method === 'GET') {
    // Only the signed-in member can read their own results: verify their Supabase session token.
    const member = url.searchParams.get('member'); const tok = (request.headers.get('authorization') || '').replace('Bearer ', '');
    if (!member || !tok || !env.SUPABASE_URL || !env.SUPABASE_KEY) return json({ error: 'unauthorised' }, 401);
    const u = await fetch(env.SUPABASE_URL + '/auth/v1/user', { headers: { authorization: 'Bearer ' + tok, apikey: env.SUPABASE_KEY } });
    if (!u.ok || (await u.json()).id !== member) return json({ error: 'unauthorised' }, 401);
    if (!env.CL_KV) return json({ results: [] });
    return json({ results: JSON.parse((await env.CL_KV.get('res:' + member)) || '[]') });
  }
  return json({ error: 'not_found' }, 404);
}


// ================= Mindbody member sign-in (OAuth) and membership read =================
// Members sign in with their own Mindbody login; nothing about Mindbody's back end is changed.
// Secrets (set with wrangler secret put, never in this public repo):
//   MB_API_KEY, MB_OAUTH_CLIENT_ID, MB_OAUTH_CLIENT_SECRET
// Vars: MB_SITE_ID (5737058). KV namespace binding: MB_KV (sign-in sessions).
// In the Mindbody developer portal, the OAuth client's redirect URI must be:
//   https://beachouse-app.matty-462.workers.dev/api/mindbody/callback
// Routes:
//   GET  /api/mindbody/login?return=URL  -> sends the member to Mindbody's sign-in page
//   POST /api/mindbody/callback          -> Mindbody posts back here; we keep the tokens server-side and return to the app with a session id
//   GET  /api/mindbody/me                -> (Authorization: Bearer <session id>) membership, next payment, visits this month,
//                                           access (ok | payment_failed | lapsed), photo, barcode
//   POST /api/mindbody/logout            -> ends the session
const MB_AUTH = 'https://signin.mindbodyonline.com/connect';
const MB_API = 'https://api.mindbodyonline.com/public/v6';
// com.beachousebondi.app://mb is the app itself: 1.2 signs in through Safari (Google blocks its sign-in inside app web views) and comes back by this link.
const MB_RETURNS = ['com.beachousebondi.app://mb', 'capacitor://localhost', 'https://localhost', 'https://beachouse-app.matty-462.workers.dev', 'https://app.beachousebondi.com', 'https://matt848.github.io'];
const MB_CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
const mbJson = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...MB_CORS } });
function mbReturnOk(u) { try { const x = new URL(u); return !x.hash && MB_RETURNS.includes(x.protocol + '//' + x.host); } catch { return false; } }
function mbRandom() { const a = new Uint8Array(24); crypto.getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, '0')).join(''); }
function mbClaims(jwt) { try { const p = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(atob(p + '='.repeat((4 - p.length % 4) % 4))); } catch { return {}; } }
// The "Beachouse website login" OAuth client has no offline_access yet (asked of Mindbody 18 Dec).
// Set the MB_SCOPE var to add it once Mindbody turns it on.
const MB_SCOPE_DEFAULT = 'email profile openid Mindbody.Api.Public.v6';

async function mindbody(request, env, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: MB_CORS });
  if (!env.MB_KV || !env.MB_OAUTH_CLIENT_ID || !env.MB_API_KEY) return mbJson({ error: 'mindbody_not_configured' }, 503);
  const site = env.MB_SITE_ID || '5737058';
  const MB_SCOPE = env.MB_SCOPE || MB_SCOPE_DEFAULT;
  const redirect = url.origin + '/api/mindbody/callback';
  const route = url.pathname.replace('/api/mindbody/', '');

  if (route === 'login' && request.method === 'GET') {
    const ret = url.searchParams.get('return') || url.origin + '/';
    if (!mbReturnOk(ret)) return new Response('Bad return address', { status: 400 });
    const state = mbRandom(), nonce = mbRandom();
    await env.MB_KV.put('state:' + state, JSON.stringify({ ret, nonce }), { expirationTtl: 600 });
    const q = new URLSearchParams({ response_mode: 'form_post', response_type: 'code id_token', client_id: env.MB_OAUTH_CLIENT_ID,
      redirect_uri: redirect, scope: MB_SCOPE, nonce, state, subscriberId: site });
    return Response.redirect(MB_AUTH + '/authorize?' + q, 302);
  }

  if (route === 'callback' && request.method === 'POST') {
    const f = await request.formData();
    const state = String(f.get('state') || ''), code = String(f.get('code') || '');
    const saved = state && await env.MB_KV.get('state:' + state, 'json');
    if (!saved || !code) return new Response('Sign-in expired. Please try again from the app.', { status: 400 });
    await env.MB_KV.delete('state:' + state);
    const tr = await fetch(MB_AUTH + '/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: env.MB_OAUTH_CLIENT_ID, client_secret: env.MB_OAUTH_CLIENT_SECRET,
        code, redirect_uri: redirect, scope: MB_SCOPE, subscriberId: site }) });
    if (!tr.ok) { console.log('mb token', tr.status, await tr.text()); return Response.redirect(saved.ret + '#mb=error', 302); }
    const tok = await tr.json();
    const claims = mbClaims(tok.id_token || '');
    if (saved.nonce && claims.nonce && claims.nonce !== saved.nonce) return Response.redirect(saved.ret + '#mb=error', 302);
    const sid = mbRandom();
    await env.MB_KV.put('sess:' + sid, JSON.stringify({ access: tok.access_token, refresh: tok.refresh_token || null,
      exp: Date.now() + (tok.expires_in || 3600) * 1000, email: claims.email || null, name: claims.name || claims.given_name || null }),
      { expirationTtl: 60 * 60 * 24 * 90 });
    return Response.redirect(saved.ret + '#mb=' + sid, 302);
  }

  const auth = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const sess = auth && await env.MB_KV.get('sess:' + auth, 'json');
  if (!sess) return mbJson({ error: 'signed_out' }, 401);

  if (route === 'logout' && request.method === 'POST') { await env.MB_KV.delete('sess:' + auth); return mbJson({ ok: true }); }

  if (route === 'me' && request.method === 'GET') {
    if (sess.exp < Date.now() + 60000 && sess.refresh) {
      const rr = await fetch(MB_AUTH + '/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: env.MB_OAUTH_CLIENT_ID, client_secret: env.MB_OAUTH_CLIENT_SECRET,
          refresh_token: sess.refresh, scope: MB_SCOPE, subscriberId: site }) });
      if (!rr.ok) { await env.MB_KV.delete('sess:' + auth); return mbJson({ error: 'signed_out' }, 401); }
      const t = await rr.json();
      sess.access = t.access_token; sess.refresh = t.refresh_token || sess.refresh; sess.exp = Date.now() + (t.expires_in || 3600) * 1000;
      await env.MB_KV.put('sess:' + auth, JSON.stringify(sess), { expirationTtl: 60 * 60 * 24 * 90 });
    } else if (sess.exp < Date.now() + 60000) {
      await env.MB_KV.delete('sess:' + auth); return mbJson({ error: 'signed_out' }, 401);
    }
    const h = { 'Api-Key': env.MB_API_KEY, 'SiteId': site, 'Authorization': 'Bearer ' + sess.access, 'accept': 'application/json' };
    const get = async (path) => { const r = await fetch(MB_API + path, { headers: h }); if (!r.ok) { console.log('mb api', path, r.status, await r.text()); return null; } return r.json(); };
    let clientId = sess.clientId;
    if (!clientId && sess.email) {
      const c = await get('/client/clients?SearchText=' + encodeURIComponent(sess.email) + '&Limit=10');
      const hit = c && (c.Clients || []).find(x => (x.Email || '').toLowerCase() === sess.email.toLowerCase());
      if (hit) { clientId = hit.Id; sess.clientId = clientId; sess.first = hit.FirstName; await env.MB_KV.put('sess:' + auth, JSON.stringify(sess), { expirationTtl: 60 * 60 * 24 * 90 }); }
    }
    // Sign in with Apple can hide the real email behind a relay address, so no Beachouse record matches it.
    if (!clientId && /@privaterelay\.appleid\.com$/i.test(sess.email || '')) return mbJson({ error: 'apple_relay' }, 404);
    if (!clientId) return mbJson({ error: 'no_client', email: sess.email }, 404);
    const now = new Date(), from = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
    const [mem, con, vis, cli, svc] = await Promise.all([
      get('/client/activeclientmemberships?ClientId=' + encodeURIComponent(clientId)),
      get('/client/clientcontracts?ClientId=' + encodeURIComponent(clientId)),
      get('/client/clientvisits?ClientId=' + encodeURIComponent(clientId) + '&StartDate=' + from + '&EndDate=' + now.toISOString().slice(0, 10)),
      get('/client/clients?ClientIds=' + encodeURIComponent(clientId)),
      get('/client/clientservices?ClientId=' + encodeURIComponent(clientId) + '&ShowActiveOnly=true')]);
    const m = mem && (mem.ClientMemberships || [])[0];
    const k = con && (con.Contracts || []).find(x => !x.EndDate || new Date(x.EndDate) > now);
    const up = k && (k.UpcomingAutopayEvents || [])[0];
    const c = cli && (cli.Clients || [])[0] || {};
    const pass = svc && (svc.ClientServices || []).find(x => (x.Remaining == null || x.Remaining > 0) && (!x.ExpirationDate || new Date(x.ExpirationDate) > now));
    // Payment failed: Mindbody marks the client Declined or Suspended, or the account owes money (negative balance).
    const failed = ['Declined', 'Suspended'].includes(c.Status) || Number(c.AccountBalance) < 0;
    const current = !!(m || k || pass) && !failed;
    return mbJson({ name: sess.first || sess.name || '', clientId,
      status: m || k ? 'Active' : 'No active membership',
      plan: (k && k.ContractName) || (m && m.Name) || (pass && pass.Name) || '',
      price: up && up.ChargeAmount != null ? '$' + Number(up.ChargeAmount).toFixed(2) : '',
      next: up ? up.ScheduleDate : null,
      visits: vis ? (vis.Visits || []).length : 0,
      // Added for app 1.2 (members-only sign-in gate and member card). 1.1 ignores these.
      access: failed ? 'payment_failed' : current ? 'ok' : 'lapsed',
      owing: Number(c.AccountBalance) < 0 ? '$' + Math.abs(Number(c.AccountBalance)).toFixed(2) : '',
      photo: c.PhotoUrl || '',
      barcode: c.Id || clientId,
      email: sess.email || '' });
  }
  return mbJson({ error: 'not_found' }, 404);
}

// ================= Busy times from real check-ins (app 1.2) =================
// Each signed-in member counts once a day when they open their member card to scan in at the front desk.
//   POST /api/busy/checkin  (Authorization: Bearer <Mindbody session id>) -> counts this visit in the current Sydney hour
//   GET  /api/busy          -> { weeks, avg: {weekday: [24 hourly averages]}, now: check-ins in the last hour }
// Kept in the MB_KV namespace: busyday:YYYY-MM-DD -> [24 counts], busyseen:YYYY-MM-DD:<session> -> 1 (dedupe).
const BUSY_CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
const busyJson = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...BUSY_CORS, ...extra } });
function sydneyParts(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
async function busy(request, env, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: BUSY_CORS });
  if (!env.MB_KV) return busyJson({ error: 'not_configured' }, 503);
  const now = sydneyParts(new Date());
  if (url.pathname === '/api/busy/checkin' && request.method === 'POST') {
    const auth = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const sess = auth && await env.MB_KV.get('sess:' + auth, 'json');
    if (!sess) return busyJson({ error: 'signed_out' }, 401);
    const who = sess.clientId || sess.email || auth;
    const seen = 'busyseen:' + now.date + ':' + who;
    if (await env.MB_KV.get(seen)) return busyJson({ ok: true, counted: false });
    await env.MB_KV.put(seen, '1', { expirationTtl: 60 * 60 * 30 });
    const key = 'busyday:' + now.date;
    const day = (await env.MB_KV.get(key, 'json')) || Array(24).fill(0);
    day[now.hour] = (day[now.hour] || 0) + 1;
    await env.MB_KV.put(key, JSON.stringify(day), { expirationTtl: 60 * 60 * 24 * 70 });
    await env.MB_KV.delete('busy:cache');
    return busyJson({ ok: true, counted: true });
  }
  if (url.pathname === '/api/busy' && request.method === 'GET') {
    const cached = await env.MB_KV.get('busy:cache', 'json');
    if (cached && cached.at > Date.now() - 5 * 60 * 1000) return busyJson(cached.data, 200, { 'cache-control': 'public, max-age=120' });
    const days = [];
    for (let i = 0; i < 56; i++) days.push(sydneyParts(new Date(Date.now() - i * 864e5)));
    const rows = await Promise.all(days.map(d => env.MB_KV.get('busyday:' + d.date, 'json')));
    const sum = {}, n = {};
    let first = null;
    rows.forEach((r, i) => {
      if (!r) return;
      const wd = days[i].wd;
      first = days[i].date;
      sum[wd] = sum[wd] || Array(24).fill(0); n[wd] = (n[wd] || 0) + 1;
      r.forEach((v, h) => { sum[wd][h] += v || 0; });
    });
    const avg = {};
    Object.keys(sum).forEach(wd => { avg[wd] = sum[wd].map(v => Math.round(v / n[wd] * 10) / 10); });
    const today = rows[0] || Array(24).fill(0);
    const weeks = first ? Math.floor((Date.parse(now.date) - Date.parse(first)) / (7 * 864e5)) + 1 : 0;
    const data = { weeks, avg, now: today[now.hour] || 0, prev: now.hour > 0 ? today[now.hour - 1] || 0 : 0, hour: now.hour, wd: now.wd };
    await env.MB_KV.put('busy:cache', JSON.stringify({ at: Date.now(), data }), { expirationTtl: 600 });
    return busyJson(data, 200, { 'cache-control': 'public, max-age=120' });
  }
  return busyJson({ error: 'not_found' }, 404);
}
