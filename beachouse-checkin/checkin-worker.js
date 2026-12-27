// Cloudflare Worker for the Beachouse Check-in iPad (worker "beachouse-checkin").
// The iPad never holds Mindbody keys, and no face data is ever sent to this server.
//
// WHAT IT DOES
//   1. Remembers WHO AGREED to face check-in (member number and date only).
//   2. Hands the iPad the Mindbody photo of a member who agreed, and of nobody else.
//   3. Says whether that member can come in (see "THE ANSWER" below).
//
// SETTINGS (Cloudflare > Workers > beachouse-checkin > Settings > Variables)
//   Secrets: MB_API_KEY, MB_STAFF_USERNAME, MB_STAFF_PASSWORD   the Mindbody login this server uses
//            KIOSK_KEY    long random text, typed once into the iPad's setup screen
//            OPTIN_KEY    optional. Lets the members' app or website server send opt-ins (see /optin). Not set = off
//   Plain:   MB_SITE_ID = 5737058
//   KV binding: KIOSK_KV (staff login token, and one "optin:<member number>" entry per member who agreed)
//
// ADDRESSES (all start with /api/kiosk and need the header  x-kiosk-key, except /privacy)
//   GET  /privacy                 the app's privacy policy (public page, Apple needs it)
//   GET  /ping                    { ok: true } when the keys work
//   GET  /search?q=TEXT           staff look up a member to set up
//   GET  /members                 everyone who agreed: [{ id, name, hasPhoto, agreedAt }]
//   POST /optin   { clientId }    member agreed
//   POST /optout  { clientId }    member changed their mind: works straight away
//   GET  /photo?clientId=ID       their Mindbody photo (only if they agreed)
//   GET  /status?clientId=ID      { ok, reason, name, plan, startsOn } (only if they agreed)

const MB_API = 'https://api.mindbodyonline.com/public/v6';
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-kiosk-key' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });

const CONSENT_VERSION = '2026-12-23';      // change this when the words on the "I agree" screen change
const MIN_AGE = 18;                        // face check-in isn't offered to anyone younger
const FORGET_AFTER_DAYS = 365;             // an opt-in ends by itself after a year with no visit
const DAY = 24 * 3600;

// ======================= THE ANSWER: can this person come in? =======================
// Which Mindbody plans let someone into the GYM. Mindbody is shared with 38°, so names matter.
// Checked against the Mindbody pricing options list on 23 Dec 2026.
const NOT_GYM = /^38|guest|\bfee\b|cancellation|payout|infrared|facial|massage|lymphatic|melano|peels|bathhouse only|communal access only|member \| 38/i;
const GYM = /gym|beachouse|miss bakers|pt client|free membership|month min/i;
export function planType(name) {
  const n = String(name || '');
  if (NOT_GYM.test(n)) return 'other';     // 38° only, a treatment, or a fee
  return GYM.test(n) ? 'gym' : 'unknown';  // unknown = a new plan name: send them to reception, don't guess
}

// Mindbody dates are Sydney dates with no time zone, so compare them as plain "2026-12-23" text.
export const sydneyToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const day = (d) => String(d || '').slice(0, 10);

// Reasons: active | suspended | owing | not_started | check_plan | no_membership | not_member
//   no_membership = had a gym plan before, nothing now.   not_member = never had a gym plan.
export function membershipAnswer(client, services, contracts, today) {
  const plans = [
    // Weekly memberships
    ...contracts.map((c) => ({ name: c.ContractName, type: planType(c.ContractName), start: day(c.StartDate),
      over: (c.EndDate && day(c.EndDate) < today) || (c.TerminationDate && day(c.TerminationDate) < today),
      suspended: /suspend/i.test(String(c.AutopayStatus || '')) })),
    // Passes, and memberships paid upfront. A used single entry has 0 left.
    ...services.map((s) => ({ name: s.Name, type: planType(s.Name), start: day(s.ActiveDate),
      over: (s.ExpirationDate && day(s.ExpirationDate) < today) || (s.Remaining != null && s.Remaining <= 0), suspended: false }))
  ];
  const gym = plans.filter((p) => p.type === 'gym');
  const live = gym.filter((p) => !p.over);
  const say = (reason, plan) => ({ ok: reason === 'active', reason, name: client.FirstName || '', plan: (plan && plan.name) || '', ...(reason === 'not_started' ? { startsOn: plan.start } : {}) });

  const paused = live.find((p) => p.suspended);
  if (client.Status === 'Suspended' || paused) return say('suspended', paused || live[0]);
  // Mindbody shows money owed as a negative balance, and marks a failed weekly payment "Declined".
  if (Number(client.AccountBalance) < 0 || client.Status === 'Declined') return say('owing');
  const now = live.find((p) => !p.start || p.start <= today);
  if (now) return say('active', now);
  if (live.length) return say('not_started', live.sort((a, b) => a.start.localeCompare(b.start))[0]);
  if (plans.some((p) => p.type === 'unknown' && !p.over)) return say('check_plan');
  return say(gym.length ? 'no_membership' : 'not_member');
}

// ======================= Mindbody =======================
async function staffToken(env, site, force = false) {
  if (!force && env.KIOSK_KV) { const t = await env.KIOSK_KV.get('staff-token'); if (t) return t; }
  const r = await fetch(MB_API + '/usertoken/issue', { method: 'POST',
    headers: { 'Api-Key': env.MB_API_KEY, 'SiteId': site, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ Username: env.MB_STAFF_USERNAME, Password: env.MB_STAFF_PASSWORD }) });
  if (!r.ok) { console.log('mb token', r.status); return null; }
  const t = (await r.json()).AccessToken;
  if (t && env.KIOSK_KV) await env.KIOSK_KV.put('staff-token', t, { expirationTtl: 6 * DAY });
  return t;
}

// Returns the answer, or null if Mindbody couldn't be reached. Never treat null as "no membership".
async function mb(env, site, path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const tok = await staffToken(env, site, attempt > 0);
    if (!tok) return null;
    const r = await fetch(MB_API + path, { headers: { 'Api-Key': env.MB_API_KEY, 'SiteId': site, 'Authorization': tok, accept: 'application/json' } });
    if (r.status === 401 && attempt === 0) continue;   // login ran out: get a new one, once
    if (!r.ok) { console.log('mb api', path.split('?')[0], r.status); return null; }
    return r.json();
  }
  return null;
}
const MAX_IDS = 20;   // Mindbody takes at most 20 client IDs in one request (its release notes, June 2022)
async function mbClient(env, site, id) {
  const r = await mb(env, site, '/client/clients?' + new URLSearchParams({ 'request.clientIds': id }));
  return r && ((r.Clients || [])[0] || false);          // null = Mindbody down, false = no such member
}

// ======================= Who agreed (no face data, just number and date) =======================
const optKey = (id) => 'optin:' + id;
async function getOptin(env, id) { return (await env.KIOSK_KV.getWithMetadata(optKey(id))).metadata || null; }
async function saveOptin(env, id, agreedAt, version = CONSENT_VERSION) {
  const m = { agreedAt, version, seen: Date.now() };
  await env.KIOSK_KV.put(optKey(id), '1', { metadata: m, expirationTtl: FORGET_AFTER_DAYS * DAY });
}
async function allOptins(env) {
  const out = []; let cursor;
  do {
    const p = await env.KIOSK_KV.list({ prefix: 'optin:', cursor });
    for (const k of p.keys) out.push({ id: k.name.slice(6), agreedAt: (k.metadata || {}).agreedAt || 0 });
    cursor = p.list_complete ? null : p.cursor;
  } while (cursor);
  return out;
}
export function ageOn(birth, today) {
  const b = day(birth); if (!/^\d{4}-\d{2}-\d{2}$/.test(b) || b < '1900') return null;
  return Number(today.slice(0, 4)) - Number(b.slice(0, 4)) - (today.slice(5) < b.slice(5) ? 1 : 0);
}

// ======================= Requests from the iPad =======================
function sameText(a, b) {   // compares keys without giving away how close a wrong one was
  if (typeof a !== 'string' || typeof b !== 'string' || !b || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function handleKiosk(request, env, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const route = url.pathname.replace(/^\/api\/kiosk\/?/, '').replace(/\/$/, '');
  if (route === 'privacy') return new Response(PRIVACY, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' } });

  const given = request.headers.get('x-kiosk-key') || '';
  if (env.REVIEW_DEMO !== 'off' && given === 'app-review-demo') return demo(route, (url.searchParams.get('clientId') || '').trim());
  if (!env.KIOSK_KEY || !env.MB_API_KEY || !env.MB_STAFF_USERNAME || !env.KIOSK_KV) return json({ error: 'not_configured' }, 503);
  const post = request.method === 'POST';
  const fromIpad = sameText(given, env.KIOSK_KEY);
  // The members' app or website server may only send opt-ins and opt-outs, nothing else.
  const fromMembersApp = !!env.OPTIN_KEY && sameText(given, env.OPTIN_KEY) && post && (route === 'optin' || route === 'optout');
  if (!fromIpad && !fromMembersApp) return json({ error: 'bad_key' }, 401);

  const site = String(env.MB_SITE_ID || '5737058');
  const today = sydneyToday();
  const body = post ? await request.json().catch(() => ({})) : {};
  const id = String((post ? body.clientId : url.searchParams.get('clientId')) || '').trim();
  const needsId = ['optin', 'optout', 'photo', 'status'].includes(route);
  if (needsId && !/^[A-Za-z0-9_-]{1,40}$/.test(id)) return json({ error: 'bad_client' }, 400);
  if ((route === 'optin' || route === 'optout') !== post) return json({ error: 'not_found' }, 404);

  if (route === 'ping') return (await staffToken(env, site)) ? json({ ok: true }) : json({ error: 'mindbody_login_failed' }, 502);

  if (route === 'search') {
    const text = (url.searchParams.get('q') || '').trim().slice(0, 60);
    if (text.length < 2) return json({ clients: [] });
    const r = await mb(env, site, '/client/clients?' + new URLSearchParams({ 'request.limit': '20', 'request.searchText': text }));
    if (!r) return json({ error: 'mindbody_unavailable' }, 502);
    return json({ clients: (r.Clients || []).map((c) => { const age = ageOn(c.BirthDate, today); return { id: String(c.Id), name: [c.FirstName, c.LastName].filter(Boolean).join(' '),
      hint: c.Email ? c.Email.replace(/^(.).*(@.*)$/, '$1***$2') : '',      // enough for staff to pick the right person
      tooYoung: age !== null && age < MIN_AGE, hasPhoto: !!c.PhotoUrl }; }) });
  }

  if (route === 'members') {
    const agreed = await allOptins(env); const people = new Map();
    const batches = []; for (let i = 0; i < agreed.length; i += MAX_IDS) batches.push(agreed.slice(i, i + MAX_IDS));
    if (batches.length) await staffToken(env, site);        // one login before asking side by side
    for (let i = 0; i < batches.length; i += 5) {
      const answers = await Promise.all(batches.slice(i, i + 5).map((b) => {
        const q = new URLSearchParams({ 'request.limit': '100' }); b.forEach((a) => q.append('request.clientIds', a.id));
        return mb(env, site, '/client/clients?' + q);
      }));
      if (answers.some((r) => !r)) return json({ error: 'mindbody_unavailable' }, 502);
      for (const r of answers) for (const c of r.Clients || []) people.set(String(c.Id), c);
    }
    return json({ members: agreed.filter((a) => people.has(a.id)).map((a) => { const c = people.get(a.id);
      return { id: a.id, name: [c.FirstName, c.LastName].filter(Boolean).join(' '), hasPhoto: !!c.PhotoUrl, agreedAt: a.agreedAt }; }) });
  }

  if (route === 'optout') { await env.KIOSK_KV.delete(optKey(id)); return json({ ok: true }); }

  if (route === 'optin') {
    const c = await mbClient(env, site, id);
    if (c === null) return json({ error: 'mindbody_unavailable' }, 502);
    if (!c) return json({ error: 'not_found' }, 404);
    const age = ageOn(c.BirthDate, today);
    if (age !== null && age < MIN_AGE) return json({ error: 'too_young' }, 403);
    await saveOptin(env, id, Date.now());
    return json({ ok: true, hasPhoto: !!c.PhotoUrl });
  }

  // From here on: only for members who agreed.
  const agreed = needsId && await getOptin(env, id);
  if (needsId && !agreed) return json({ error: 'not_opted_in' }, 403);

  if (route === 'photo') {
    const c = await mbClient(env, site, id);
    if (c === null) return json({ error: 'mindbody_unavailable' }, 502);
    if (!c || !/^https:\/\//.test(c.PhotoUrl || '')) return json({ error: 'no_photo' }, 404);
    const img = await fetch(c.PhotoUrl);
    const type = img.headers.get('content-type') || '';
    if (!img.ok || !type.startsWith('image/')) return json({ error: 'no_photo' }, 404);
    return new Response(img.body, { headers: { 'content-type': type, 'cache-control': 'no-store', ...CORS } });
  }

  if (route === 'status') {
    const q = '?' + new URLSearchParams({ 'request.clientId': id, 'request.limit': '200' });
    const [c, sv, con] = await Promise.all([mbClient(env, site, id),
      mb(env, site, '/client/clientservices' + q + '&request.showActiveOnly=false'), mb(env, site, '/client/clientcontracts' + q)]);
    if (c === null || !sv || !con) return json({ error: 'mindbody_unavailable' }, 502);
    if (!c) return json({ error: 'not_found' }, 404);
    // They're still visiting, so keep the opt-in going (saved at most once a month).
    if (Date.now() - (agreed.seen || 0) > 30 * DAY * 1000) await saveOptin(env, id, agreed.agreedAt, agreed.version);
    return json(membershipAnswer(c, sv.ClientServices || [], con.Contracts || [], today));
  }

  return json({ error: 'not_found' }, 404);
}

// Made-up members for version 1.0 of the app, which Apple is reviewing. From 1.1 the app has its own demo inside it.
function demo(route, id) {
  const DEMO = { 'demo-1': { name: 'Alex', plan: 'Demo membership', reason: 'active' }, 'demo-2': { name: 'Jordan', plan: '', reason: 'owing' } };
  if (route === 'ping') return json({ ok: true, demo: true });
  if (route === 'status') { const d = DEMO[id]; return d ? json({ ok: d.reason === 'active', reason: d.reason, name: d.name, plan: d.plan }) : json({ error: 'not_found' }, 404); }
  if (route === 'search') return json({ clients: Object.entries(DEMO).map(([cid, d]) => ({ id: cid, name: d.name + ' (demo)', hint: d.reason === 'active' ? 'demo, active' : 'demo, owes money', hasPhoto: false })) });
  return json({ error: 'not_found' }, 404);
}

const PRIVACY = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Beachouse Check-in privacy policy</title><style>body{font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.55;color:#111}h1{font-size:28px}h2{font-size:19px;margin-top:28px}</style></head><body>
<h1>Beachouse Check-in privacy policy</h1>
<p>Beachouse Check-in is the iPad app at the Beachouse gym front desk in Bondi. Members who choose to can check in with their face, so they don't need their phone or pass. This page explains how it uses face recognition.</p>
<h2>It's your choice</h2><p>Face check-in only works for a member who has read what it does and agreed. It is separate from your membership terms. If you say no, or change your mind, you check in at the desk as before and nothing else about your membership changes. It isn't offered to anyone under 18.</p>
<h2>What it does with your face</h2><p>The camera is off until someone taps the screen. The iPad then compares the face in front of it with the Mindbody profile photos of the members who agreed. To compare them it turns each face into a set of numbers (a biometric template). Under Australian privacy law this is sensitive information, even when it is only held for a moment.</p>
<h2>What is kept</h2><p>No camera picture, video or face numbers are saved. The numbers from the camera are dropped as soon as the check is finished, whether or not there was a match. The numbers made from members' Mindbody photos are held only in the iPad's working memory while the app is open, are made again at least once a day, and are never written to its storage. Your profile photo stays in Mindbody.</p>
<h2>What is recorded</h2><p>Your Mindbody member number and the date you agreed. This is kept on Beachouse's server (Cloudflare) until you change your mind, or for 12 months after your last face check-in.</p>
<h2>Who gets it</h2><p>Face numbers never leave the iPad. They are not sent to Mindbody, Cloudflare, Apple or anyone else, and are not used for advertising or anything other than check-in. The iPad asks Beachouse's server for your photo and whether your membership is active, and the server gets both from Mindbody. Mindbody and Cloudflare may handle information outside Australia, including in the United States.</p>
<h2>If it gets it wrong</h2><p>Face matching can make mistakes. If the iPad doesn't know you or shows the wrong answer, reception will check you in. The iPad never makes the final decision about your membership.</p>
<h2>Change your mind, ask or complain</h2><p>Tell reception or email support@beachousebondi.com to stop face check-in, see what is recorded, correct it or make a complaint. If you aren't happy with the answer, you can contact the Office of the Australian Information Commissioner at oaic.gov.au.</p>
</body></html>`;

// Runs on its own as the worker "beachouse-checkin".
export default { fetch: (request, env) => handleKiosk(request, env, new URL(request.url)) };
