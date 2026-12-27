// A pretend Mindbody and a pretend card reader with made-up people, for the demo and the tests. Nothing here reaches the real ones.
export function pretendMindbody() {
  const state = { price: 45, calls: [], down: false, noSale: false, noVisits: false, sales: [], visits: [], nextId: 9100,
    clients: [{ Id: '9001', FirstName: 'Ana', LastName: 'Example', Email: 'ana@example.com', PhotoUrl: 'on file', LiabilityRelease: true }], services: {}, nextSale: 500 };
  // Reception ringing up a single entry on Mindbody's own checkout screen.
  state.sell = (id = state.clients.at(-1).Id, product = 100333) => void (state.services[id] = state.services[id] || []).push({ Id: state.nextSale++, ProductId: product, Name: 'Beachouse Gym | Single Entry', Remaining: 1 });
  const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const find = (id) => state.clients.find((c) => c.Id === String(id));
  state.fetch = async (url, init = {}) => {
    const u = new URL(url), q = u.searchParams, path = u.pathname.replace('/public/v6', ''), body = init.body ? JSON.parse(init.body) : {};
    state.calls.push({ path, body });
    if (state.down) return reply({ Error: { Code: 'Down' } }, 503);
    if (path === '/usertoken/issue') return reply({ AccessToken: 'pretend' });
    if (path === '/sale/services') return reply({ Services: [{ Id: '100333', Name: 'Beachouse Gym | Single Entry', Price: state.price, OnlinePrice: state.price }] });
    if (path === '/site/liabilitywaiver') return reply({ LiabilityWaiver: '<p>This is where your own Mindbody waiver shows, word for word.</p>', ModifiedDateTime: '2026-12-01T00:00:00Z' });
    if (path === '/client/requiredclientfields') return reply({ RequiredClientFields: state.wantsMore ? ['Email', 'MobilePhone'] : ['Email'] });
    if (path === '/client/clients') { const t = (q.get('request.searchText') || '').toLowerCase(); return reply({ Clients: state.clients.filter((c) => c.Email.toLowerCase().includes(t)) }); }
    if (path === '/client/clientservices') return reply({ ClientServices: state.services[q.get('request.clientId')] || [] });
    if (path === '/client/addclient') { if (state.wantsMore) return reply({ Error: { Code: 'InvalidParameter', Message: 'MobilePhone is a required field' } }, 400); const c = { ...body, Id: String(state.nextId++), PhotoUrl: '' }; state.clients.push(c); return reply({ Client: c }); }
    if (path === '/client/acceptliabilitywaiver') { find(body.ClientId).LiabilityRelease = true; return reply({}); }
    if (path === '/client/uploadclientphoto') { find(body.ClientId).PhotoUrl = 'data:image/jpeg;base64,' + body.Bytes; return reply({}); }
    if (path === '/sale/checkoutshoppingcart') { if (state.noSale) return reply({ Error: { Code: 'CardOrPaymentError' } }, 400); const pay = body.Payments[0]; if (pay.Type === 'CreditCard') { state.charges = (state.charges || 0) + 1; if (state.lostSale) { if (state.lostSale === 'sold') state.sell(body.ClientId); return reply({}, 504); } if (/0002$/.test(pay.Metadata.CreditCardNumber)) return reply({ Error: { Code: 'CardOrPaymentError' } }, 400); state.sell(body.ClientId); } state.sales.push(body); return reply({ ShoppingCart: { GrandTotal: body.Payments[0].Metadata.Amount } }); }
    if (path === '/sale/alternativepaymentmethods') return reply({ PaymentMethods: state.noWallets ? [] : [{ Id: 7, Name: 'Apple Pay' }, { Id: 8, Name: 'Google Pay' }] });
    if (path === '/sale/initiatecheckoutshoppingcart') { state.started = body; return reply({ RedirectUrl: 'https://pay.mindbody.example/' + body.Payments[0].PaymentMethodId }); }
    if (path === '/sale/completecheckoutshoppingcart') { state.asked = (state.asked || 0) + 1; if (body.AccessToken !== 'good') return reply({ Error: { Code: 'InvalidParameter', Message: 'No' } }, 400); if (state.slow && state.asked <= state.slow) return reply({ Error: { Code: 'UnsuccessfulPaymentStatus', Message: 'The payment has not succeeded yet' } }, 400); if (state.completed) return reply({ Error: { Code: 'X', Message: 'This cart was already processed' } }, 400); state.completed = true; state.sell(body.ClientId); return reply({}); }
    if (path === '/client/addarrival') { if (state.noVisits) return reply({ Error: { Code: 'PermissionDenied' } }, 403); state.visits.push(body.ClientId); return reply({ ArrivalAdded: true }); }
    return reply({ Error: { Code: 'NotFound' } }, 404);
  };
  return state;
}
// The same calls as the real card reader. The answer changes only when somebody "taps". beforeCancel lets a test have the card go through at the last second.
export function pretendReader() {
  const r = { list: [], asks: 0, off: false, tap: (what) => { const p = r.list.at(-1); if (p && p.status === 'waiting') p.status = what; },
    create: async (o) => { r.list.push({ order: o.id, cents: o.cents, status: 'declined' }); return String(r.list.length); }, ask: async (id) => { if (r.off) return false; r.asks++; r.list[id - 1].status = 'waiting'; return true; },
    status: async (id) => r.list[id - 1].status, cancel: async (id) => { if (r.beforeCancel) r.beforeCancel(); const p = r.list[id - 1]; if (p.status !== 'paid') p.status = 'cancelled'; return p.status; }, about: async () => ({ label: 'Pretend', online: !r.off }) };
  return r;
}
// A pretend Square: its app takes the tap, and its server is asked about it afterwards.
export function pretendSquare() {
  const s = { payments: [], orders: {}, down: false, noNote: false, n: 0 };
  const read = (link) => JSON.parse(decodeURIComponent(link.split('data=')[1]));
  s.tap = (link, extra = {}) => { const d = read(link), id = 'SQORDER' + (++s.n), p = { id: 'SQPAY' + s.n, order_id: id, status: 'COMPLETED', location_id: d.location_id, amount_money: { amount: Number(d.amount_money.amount), currency: d.amount_money.currency_code }, created_at: new Date().toISOString(), ...extra };
    s.payments.unshift(p); s.orders[id] = { id, location_id: d.location_id, state: 'COMPLETED', line_items: [{ note: s.noNote ? '' : d.notes }], tenders: [{ id: p.id, payment_id: p.id }] }; return { status: 'ok', transaction_id: id, client_transaction_id: 'C' + s.n, state: d.state }; };
  s.stop = (link, error_code = 'payment_canceled') => ({ status: 'error', error_code, state: read(link).state });
  s.fetch = async (url) => { const path = url.replace('https://connect.squareup.com/v2/', ''), reply = (o) => new Response(JSON.stringify(o || {}), { status: o ? 200 : 404 }); let m;
    if (s.down) return new Response('{}', { status: 503 });
    if (path.startsWith('payments?')) { const from = Date.parse(new URL(url).searchParams.get('begin_time')); return reply({ payments: s.payments.filter((p) => Date.parse(p.created_at) >= from) }); }
    if ((m = /^payments\/(\w+)$/.exec(path))) { const p = s.payments.find((x) => x.id === m[1]); return reply(p && { payment: p }); }
    if ((m = /^orders\/(\w+)$/.exec(path))) return reply(s.orders[m[1]] && { order: s.orders[m[1]] });
    return reply(path === 'locations/LDEMO' && { location: { name: 'Beachouse', status: 'ACTIVE', currency: 'AUD', capabilities: ['CREDIT_CARD_PROCESSING'] } }); };
  return s;
}
export const squareEnv = (mindbody, square) => ({ ...pretendEnv(mindbody), READER: 'square', SQUARE_TOKEN: 'x', SQUARE_APP_ID: 'app', SQUARE_LOCATION_ID: 'LDEMO', BUY_URL: 'https://buy.example/', SQUARE_FETCH: square.fetch });
export function pretendStore() {
  const orders = new Map(), sec = () => Math.floor(Date.now() / 1000); let token = null;
  return { orders, token: async () => token, setToken: async (v) => { token = v; }, add: async (o) => void orders.set(o.id, { ...o, pay_id: null, step: 'new', at: sec() }), get: async (id) => orders.has(id) ? { ...orders.get(id) } : null,
    setPay: async (id, p) => void Object.assign(orders.get(id), { pay_id: p, step: 'paying', at: sec() }), move: async (id, from, to) => { const o = orders.get(id); if (!o || o.step !== from) return false; Object.assign(o, { step: to, at: sec() }); return true; },
    claim: async (id, by) => { if ([...orders.values()].some((o) => o.paid_by === by && o.id !== id)) return false; orders.get(id).paid_by = by; return true; },
    left: async (before) => [...orders.values()].filter((o) => o.step === 'paying' && o.at < before) };
}
export const pretendEnv = (mindbody, reader) => ({ ...(reader ? { READER: 'stripe', PAY: reader } : { READER: 'mindbody' }), MB_API_KEY: 'x', MB_STAFF_USERNAME: 'x', MB_STAFF_PASSWORD: 'x', BUY_KEY: 'demo', SIGN_KEY: 'made-up signing words for the demo only', MB_SERVICE_ID: '100333', MB_LOCATION_ID: '98', MB_PAY_METHOD_ID: '99', STORE: pretendStore(), FETCH: mindbody.fetch });
