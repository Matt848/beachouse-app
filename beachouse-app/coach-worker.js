// Cloudflare Worker for app.beachousebondi.com/api/coach
// Keeps the Anthropic API key on the server. Set the secret with: wrangler secret put ANTHROPIC_API_KEY
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/track') return track(request, env);
    if (url.pathname.startsWith('/api/clearlabs/')) return clearlabs(request, env, url);
    if (url.pathname !== '/api/coach') return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    let body;
    try { body = await request.json(); } catch { return new Response('Bad request', { status: 400 }); }
    const messages = (body.messages || []).slice(-12).filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({ role: m.role, content: m.content.slice(0, 2000) }));
    if (!messages.length || messages[messages.length - 1].role !== 'user') return new Response('Bad request', { status: 400 });
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.COACH_MODEL || 'claude-haiku-4-5', max_tokens: 500, system: String(body.system || '').slice(0, 8000), messages })
    });
    if (!r.ok) return new Response(JSON.stringify({ error: 'coach_unavailable' }), { status: 502, headers: { 'content-type': 'application/json' } });
    const j = await r.json();
    const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    return new Response(JSON.stringify({ text }), { headers: { 'content-type': 'application/json' } });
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
