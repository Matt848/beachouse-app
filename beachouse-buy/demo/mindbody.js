// A pretend Mindbody and a pretend card reader with made-up people, for the demo and the tests. Nothing here reaches the real ones.
export function pretendMindbody() {
  const state = { price: 45, calls: [], down: false, noSale: false, noVisits: false, sales: [], visits: [], nextId: 9100,
    clients: [{ Id: '9001', FirstName: 'Ana', LastName: 'Example', Email: 'ana@example.com', PhotoUrl: 'on file', LiabilityRelease: true }] };
  const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const find = (id) => state.clients.find((c) => c.Id === String(id));
  state.fetch = async (url, init = {}) => {
    const u = new URL(url), q = u.searchParams, path = u.pathname.replace('/public/v6', ''), body = init.body ? JSON.parse(init.body) : {};
    state.calls.push({ path, body });
    if (state.down) return reply({ Error: { Code: 'Down' } }, 503);
    if (path === '/usertoken/issue') return reply({ AccessToken: 'pretend' });
    if (path === '/sale/services') return reply({ Services: [{ Id: '100333', Name: 'Beachouse Gym | Single Entry', Price: state.price, OnlinePrice: state.price }] });
    if (path === '/site/liabilitywaiver') return reply({ LiabilityWaiver: '<p>This is where your own Mindbody waiver shows, word for word.</p>', ModifiedDateTime: '2026-12-01T00:00:00Z' });
    if (path === '/client/clients') { const t = (q.get('request.searchText') || '').toLowerCase(); return reply({ Clients: state.clients.filter((c) => c.Email.toLowerCase().includes(t)) }); }
    if (path === '/client/addclient') { if (state.wantsMore) return reply({ Error: { Code: 'InvalidParameter', Message: 'MobilePhone is a required field' } }, 400); const c = { ...body, Id: String(state.nextId++), PhotoUrl: '' }; state.clients.push(c); return reply({ Client: c }); }
    if (path === '/client/acceptliabilitywaiver') { find(body.ClientId).LiabilityRelease = true; return reply({}); }
    if (path === '/client/uploadclientphoto') { find(body.ClientId).PhotoUrl = 'data:image/jpeg;base64,' + body.Bytes; return reply({}); }
    if (path === '/sale/checkoutshoppingcart') { if (state.noSale) return reply({ Error: { Code: 'CardOrPaymentError' } }, 400); state.sales.push(body); return reply({ ShoppingCart: { GrandTotal: body.Payments[0].Metadata.Amount } }); }
    if (path === '/client/addarrival') { if (state.noVisits) return reply({ Error: { Code: 'PermissionDenied' } }, 403); state.visits.push(body.ClientId); return reply({ ArrivalAdded: true }); }
    return reply({ Error: { Code: 'NotFound' } }, 404);
  };
  return state;
}
// status changes only when somebody "taps". beforeCancel lets a test have the card go through at the last second.
export function pretendReader() {
  const r = { list: [], tap: (what) => { const p = r.list.at(-1); if (p && p.status === 'waiting') p.status = what; },
    start: async (orderId, cents) => { r.list.push({ orderId, cents, status: 'waiting' }); return String(r.list.length); },
    status: async (id) => r.list[id - 1].status, cancel: async (id) => { if (r.beforeCancel) r.beforeCancel(); const p = r.list[id - 1]; if (p.status === 'waiting') p.status = 'cancelled'; } };
  return r;
}
export function pretendStorage() {
  const m = new Map();
  return { m, get: async (k, type) => { const v = m.has(k) ? m.get(k) : null; return v !== null && type === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k) };
}
export const pretendEnv = (mindbody, reader) => ({ MB_API_KEY: 'x', MB_STAFF_USERNAME: 'x', MB_STAFF_PASSWORD: 'x', BUY_KEY: 'demo', SIGN_KEY: 'made-up signing words for the demo only', MB_SERVICE_ID: '100333', MB_LOCATION_ID: '98', MB_PAY_METHOD_ID: '99', BUY_KV: pretendStorage(), PAY: reader, FETCH: mindbody.fetch });
