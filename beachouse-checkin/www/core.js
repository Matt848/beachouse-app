// Beachouse Check-in: face matching and on-device member store.
// Face data never leaves the iPad: each member is kept as a few 128-number face "fingerprints"
// (no photos), linked to their Mindbody client ID. Works in the app and in Node tests.
(function (root) {
  const STORE_KEY = 'bh_checkin_members_v1';
  const RETENTION_DAYS = 365;   // a member not seen for a year is removed automatically

  function distance(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s);
  }

  // Average of several samples taken at enrolment (steadier than one frame).
  function meanDescriptor(list) {
    const out = new Array(list[0].length).fill(0);
    for (const d of list) for (let i = 0; i < d.length; i++) out[i] += d[i] / list.length;
    return out;
  }

  // Best match across all enrolled members. A match needs:
  //  - distance under `threshold` (0.45 is strict; face-api's own default is 0.6), and
  //  - a clear gap to the next-closest different member, so look-alikes are not confused.
  function bestMatch(descriptor, members, threshold = 0.45, margin = 0.06) {
    let best = null, second = Infinity;
    for (const m of members) {
      let d = Infinity;
      for (const s of m.samples) d = Math.min(d, distance(descriptor, s));
      if (!best || d < best.distance) { if (best) second = Math.min(second, best.distance); best = { member: m, distance: d }; }
      else second = Math.min(second, d);
    }
    if (!best || best.distance > threshold) return null;
    if (second - best.distance < margin) return null;
    return best;
  }

  // Similarity shown to staff when checking a new scan against the Mindbody profile photo.
  function photoVerdict(d) {
    if (d <= 0.45) return 'match';
    if (d <= 0.55) return 'unsure';
    return 'different';
  }

  function makeStore(storage) {
    const load = () => { try { return JSON.parse(storage.getItem(STORE_KEY) || '[]'); } catch { return []; } };
    const save = (list) => storage.setItem(STORE_KEY, JSON.stringify(list));
    return {
      all: load,
      upsert(member) {
        const list = load().filter(m => String(m.clientId) !== String(member.clientId));
        list.push(member); save(list); return member;
      },
      remove(clientId) { save(load().filter(m => String(m.clientId) !== String(clientId))); },
      clear() { save([]); },
      touch(clientId, when = Date.now()) {
        const list = load(); const m = list.find(x => String(x.clientId) === String(clientId));
        if (m) { m.lastSeen = when; save(list); }
      },
      // Drop members not seen (or enrolled) within the retention window.
      prune(now = Date.now()) {
        const cutoff = now - RETENTION_DAYS * 864e5;
        const list = load(); const keep = list.filter(m => (m.lastSeen || m.consentAt || 0) >= cutoff);
        if (keep.length !== list.length) save(keep);
        return list.length - keep.length;
      }
    };
  }

  // Turns the server's answer into what the kiosk shows and plays.
  function verdict(status) {
    if (!status || status.error) return { kind: 'error', title: 'Check-in isn\u2019t working', sub: 'Please see reception.' };
    if (status.ok) return { kind: 'ok', title: 'Welcome' + (status.name ? ', ' + status.name : ''), sub: status.plan || 'You\u2019re all good.' };
    if (status.reason === 'owing') return { kind: 'owing', title: (status.name ? status.name + ', your' : 'Your') + ' account needs attention', sub: 'Please see reception.' };
    return { kind: 'owing', title: (status.name ? status.name + ', no' : 'No') + ' active membership', sub: 'Please see reception.' };
  }

  const api = { distance, meanDescriptor, bestMatch, photoVerdict, makeStore, verdict, STORE_KEY, RETENTION_DAYS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.BHCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
