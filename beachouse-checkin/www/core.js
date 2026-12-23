// Beachouse Check-in: the rules of the app, with no screen or camera code. Works in the app and in Node tests.
//
// HOW FACES ARE HANDLED
//   A "face" here is 128 numbers made from a picture. They are kept in `makeFaces()` below, which is only the
//   iPad's working memory. They are never written to storage and are gone when the app closes.
(function (root) {
  // ---------- comparing faces ----------
  const MATCH = 0.45;     // how different two faces may be and still count as the same person (0 = identical). The engine's own limit is 0.6; lower is stricter
  const CLEAR_GAP = 0.06; // the next-closest member must be at least this much further away, so twins and look-alikes go to reception

  function distance(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s);
  }

  // members: [{ id, name, face }]. Returns the matching member, or null when nobody is close enough or two are too alike.
  function bestMatch(face, members, limit = MATCH, gap = CLEAR_GAP) {
    const near = members.filter(m => m.face).map(m => ({ member: m, d: distance(face, m.face) })).sort((a, b) => a.d - b.d);
    if (!near.length || near[0].d > limit) return null;
    if (near[1] && near[1].d - near[0].d < gap) return null;
    return near[0].member;
  }

  // ---------- faces in working memory ----------
  const REDO_AFTER = 20 * 3600e3;   // make each one again from the Mindbody photo after 20 hours, so a new photo is picked up daily
  function makeFaces() {
    const map = new Map();          // member number -> { id, name, hasPhoto, face, madeAt, problem }
    return {
      all: () => [...map.values()],
      get: id => map.get(String(id)),
      set: m => map.set(String(m.id), { ...map.get(String(m.id)), ...m, id: String(m.id) }),
      remove: id => map.delete(String(id)),
      clear: () => map.clear(),
      // Bring the list in line with the server: people who opted out are dropped straight away.
      sync(list) {
        const keep = new Set(list.map(m => String(m.id)));
        for (const id of [...map.keys()]) if (!keep.has(id)) map.delete(id);
        list.forEach(m => this.set(m));
      },
      // Members whose photo still has to be turned into a face, or is due again.
      todo: (now = Date.now()) => [...map.values()].filter(m => m.hasPhoto && !(now - (m.madeAt || 0) < REDO_AFTER))
    };
  }

  // ---------- what the screen says and which sound plays ----------
  // Sounds: ding = come in. buzz = the membership needs sorting out. none = the app couldn't tell, which isn't the member's fault.
  const DESK = 'Please see reception.';
  function niceDate(iso) {
    const [y, m, d] = String(iso || '').split('-').map(Number);
    return d ? new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }) : 'a later date';
  }
  function verdict(status) {
    const s = status || {}, who = s.name ? s.name + ', ' : '';
    const cap = t => t.charAt(0).toUpperCase() + t.slice(1);
    switch (s.reason) {
      case 'active': return { kind: 'ok', sound: 'ding', title: 'Welcome' + (s.name ? ', ' + s.name : ''), sub: 'Has a membership' + (s.plan ? ': ' + s.plan : '') };
      case 'suspended': return { kind: 'stop', sound: 'buzz', title: cap(who + 'your membership is suspended'), sub: DESK };
      case 'no_membership': return { kind: 'stop', sound: 'buzz', title: (s.name || 'This account') + ' does not have a membership', sub: DESK };
      case 'not_member': return { kind: 'stop', sound: 'buzz', title: (s.name ? s.name + ' is not' : 'Not') + ' currently a member', sub: DESK };
      case 'owing': return { kind: 'stop', sound: 'buzz', title: cap(who + 'your account needs attention'), sub: DESK };
      case 'not_started': return { kind: 'stop', sound: 'buzz', title: cap(who + 'your membership starts on ' + niceDate(s.startsOn)), sub: DESK };
      case 'no_match': return { kind: 'desk', sound: 'none', title: 'We couldn\u2019t match your face', sub: 'Please check in at reception.' };
      case 'check_plan': return { kind: 'desk', sound: 'none', title: cap(who + 'please see reception'), sub: 'We need to check your plan.' };
      case 'offline': return { kind: 'desk', sound: 'none', title: 'No internet right now', sub: 'Please check in at reception.' };
      default: return { kind: 'desk', sound: 'none', title: 'Check-in isn\u2019t working', sub: 'Please check in at reception.' };
    }
  }

  // ---------- demo: made-up people, no server and no Mindbody (kiosk key: app-review-demo) ----------
  // Apple's reviewers use it, and so can you to try every answer with your own face.
  const DEMO_KEY = 'app-review-demo';
  const DEMO = [
    { id: 'demo-1', name: 'Alex Demo', reason: 'active', plan: 'Beachouse Gym | 3 Month Minimum', hint: 'has a membership' },
    { id: 'demo-2', name: 'Jordan Demo', reason: 'owing', hint: 'owes money' },
    { id: 'demo-3', name: 'Sam Demo', reason: 'suspended', hint: 'membership is suspended' },
    { id: 'demo-4', name: 'Riley Demo', reason: 'no_membership', hint: 'membership has ended' },
    { id: 'demo-5', name: 'Casey Demo', reason: 'not_member', hint: 'never had a membership' },
    { id: 'demo-6', name: 'Taylor Demo', reason: 'not_started', startsOn: '2027-01-04', hint: 'starts later' }
  ];

  const api = { MATCH, CLEAR_GAP, distance, bestMatch, makeFaces, verdict, DEMO_KEY, DEMO };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.BHCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
