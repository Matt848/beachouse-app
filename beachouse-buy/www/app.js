// The buy app's screens. Everything someone types is wiped when they finish, start over or walk away.
function startBuy({ api, words, saveKey, hasKey = true, madeUpPhoto = null, demoPay = null, madeUpCard = null, square = () => '', saved = null, pollMs = 1200, deskPollMs = 5000, onScreen = () => {}, back = null, openPay = (link) => { location.href = link; }, hold = { save() {}, load: () => null, clear() {} } }) {
  const root = document.getElementById('kiosk');
  const blank = () => ({ firstName: '', lastName: '', email: '', agreed: false, photo: '', ticket: '', msg: '', how: '', link: '', ref: '', txn: '', scan: '', opened: false, noCamera: false, rule: '', tries: 0, number: '', expiry: '', cvv: '', cardName: '' });
  let s = blank(), shop = null, now = '', timer = null, poll = null, stream = null, busy = false, visit = 0;
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
  const $ = (q) => root.querySelector(q), $$ = (q) => [...root.querySelectorAll(q)];
  const money = () => '$' + (Number.isInteger(shop.price) ? shop.price : shop.price.toFixed(2));
  const btn = (act, label, kind = '') => `<button type="button" data-do="${act}" class="${kind}">${label}</button>`;
  const box = (id, label, more = '') => `<label class="box"><span>${label}</span><input id="${id}" value="${esc(s[id])}" autocomplete="off" autocorrect="off" spellcheck="false" ${more}></label>`;
  const note = () => s.msg ? `<p class="err" role="alert">${esc(s.msg)}</p>` : '';
  const fixed = madeUpCard ? ' readonly' : '';   // the demo never takes a real card number
  const steps = (n) => `<p class="steps">Step ${n} of 3</p>`;
  const person = '<svg viewBox="0 0 100 100" fill="currentColor" aria-hidden="true"><circle cx="50" cy="34" r="19"/><path d="M12 92c0-24 16-34 38-34s38 10 38 34z"/></svg>';
  const tick = '<svg class="mark" viewBox="0 0 100 100" fill="none" stroke="#fff" stroke-width="13" aria-hidden="true"><path d="M12 54l25 26 51-58"/></svg>';
  const card = '<svg class="card" viewBox="0 0 120 84" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" aria-hidden="true"><rect x="4" y="14" width="74" height="56" rx="8"/><path d="M4 32h74M16 54h22M90 28q9 14 0 28M102 20q15 22 0 44"/></svg>';

  const SCREENS = {
    setup: () => ({ html: `<h1>Set up this device</h1><p>Type the desk key once. It stays on this device.</p><label class="box"><span>Desk key</span><input id="key" type="password" autocomplete="off"></label>${note()}${btn('test', 'Test and save')}` }),
    wait: () => ({ html: `<h1>${esc(s.msg || 'One moment')}</h1>` }),
    closed: () => ({ look: 'desk', html: `<h1>Please buy at reception</h1><p>This screen can\u2019t sell right now.</p>${btn('restart', 'Try again', 'second')}` }),
    buy: () => ({ html: `<h1>Single entry</h1><b class="price">${money()}</b><p>1 entry only, valid today. No re-entry. No refunds for change of mind.</p>${btn('start', 'Buy now')}` }),
    details: () => ({ wait: 150, html: `${steps(1)}<h1>Your details</h1>${box('firstName', 'First name', 'autocapitalize="words"')}${box('lastName', 'Last name', 'autocapitalize="words"')}${box('email', 'Email', 'type="email" inputmode="email" autocapitalize="none"')}<label class="tick"><input type="checkbox" id="agreed" ${s.agreed ? 'checked' : ''}><span>I\u2019m 16 or over and I agree to the waiver, terms and privacy policy</span></label>${note()}${btn('photo', 'Next')}${btn('read', 'Read the waiver, terms and privacy policy', 'quiet')}${btn('restart', 'Start over', 'second')}` }),
    read: () => ({ wait: 300, html: `<h1>Waiver, terms and privacy</h1><div class="read" tabindex="0"><b>Waiver</b>${esc(shop.waiver.text)}<b>Terms</b>${esc(words.terms)}<b>Privacy</b>${esc(words.privacy)}</div>${btn('back', 'Back')}` }),
    photo: () => ({ wait: 150, html: `${steps(2)}<h1>Your photo</h1><p>${s.rule ? '' : 'Just you, facing the camera. No glasses or hat.'}</p>${s.rule ? `<p class="err" role="alert">${esc(s.rule)}</p>` : ''}<div class="cam">${s.photo ? `<img src="${esc(s.photo)}" alt="Your photo">` : stream ? '<video autoplay playsinline muted></video>' : person}</div>${note()}${
      s.photo && s.rule ? btn('camera', 'Take it again') + (s.tries > 2 ? btn('order', 'Carry on. Reception will check it', 'second') : '') : s.photo ? btn('order', 'Next') + btn('camera', 'Take it again', 'second') : (stream ? btn('snap', 'Take photo') : btn('camera', 'Open the camera')) + (madeUpPhoto && !stream ? btn('madeup', 'Demo: use a made-up photo', 'second') : '') + (s.noCamera && !madeUpPhoto ? btn('order', 'Carry on without a photo', 'second') : '')}${btn('restart', 'Start over', 'quiet')}` }),
    pay: () => s.how === 'desk'
      ? { html: `${steps(3)}<h1>Pay ${money()}</h1>${s.scan ? `<div class="scan">${square(s.scan)}</div><p class="big" role="status">Scan this with your phone to use Apple Pay or Google Pay</p>${btn('typecard', 'Type a card instead')}` : ''}${demoPay ? btn('tap', 'Demo: pretend they paid', 'second') : ''}${btn('stop', 'Cancel', 'quiet')}` }
      : s.how === 'phone' ? { html: `${steps(3)}<h1>Pay ${money()}</h1>${card}<p class="big" role="status">${s.msg ? esc(s.msg) : s.opened ? 'Finish paying in Square. This screen changes when it\u2019s done.' : 'Press Pay now, then tap your card when it asks.'}</p>${s.opened ? '' : btn('openpay', 'Pay now')}${btn('stop', 'Cancel', 'quiet')}` }
      : { html: `${steps(3)}<h1>Pay ${money()}</h1>${card}<p class="big" role="status">${s.msg ? esc(s.msg) : 'Tap your card on the card reader'}</p>${s.msg ? btn('again', 'Try again') : ''}${btn('stop', 'Cancel', 'quiet')}` },
    card: () => ({ html: `${steps(3)}<h1>Pay ${money()} by card</h1>${box('number', 'Card number', 'inputmode="numeric" maxlength="23"' + fixed)}${box('expiry', 'Expiry (MM/YY)', 'inputmode="numeric" maxlength="5"' + fixed)}${box('cvv', 'Security code', 'inputmode="numeric" maxlength="4"' + fixed)}${box('cardName', 'Name on the card', 'autocapitalize="words"')}${note()}${btn('charge', 'Pay ' + money())}${btn('topay', 'Back', 'second')}` }),
    welcome: () => ({ look: 'ok', wait: 8, html: `${tick}<h1>Welcome to Beachouse, ${esc(s.firstName)}</h1><p class="big">You may enter.</p>` }),
    reception: () => ({ look: 'desk', wait: 45, html: `<h1>Please see reception</h1><p>They\u2019ll finish this with you. You haven\u2019t been charged.</p>${btn('restart', 'Done')}` }),
    paidhelp: () => ({ look: 'desk', wait: 120, html: `<h1>You\u2019ve paid. Please see reception</h1><p>Your card went through, but your entry didn\u2019t save. Don\u2019t pay again.</p>${btn('restart', 'Done')}` }),
    unsure: () => ({ look: 'desk', wait: 120, html: `<h1>Please see reception</h1><p>We lost the connection, so we can\u2019t tell if your card was charged. Reception will check. Don\u2019t pay again yet.</p>${btn('restart', 'Done')}` })
  };

  function show(name) {
    now = name; const v = SCREENS[name]();
    root.innerHTML = `<section class="screen ${v.look || ''}" data-screen="${name}"><div class="brand">BEACHOUSE</div><div class="in">${v.html}</div></section>`;
    if (stream && $('video')) $('video').srcObject = stream;
    refresh(); touch(); onScreen(name);
  }
  const paying = () => now === 'pay' || now === 'card';
  const leave = () => paying() ? stop() : restart();
  function touch() { clearTimeout(timer); const w = paying() ? (s.how === 'desk' || s.opened ? 300 : 90) : (SCREENS[now]() || {}).wait; if (w) timer = setTimeout(leave, w * 1000); }
  async function restart() {
    visit++; busy = false; clearTimeout(poll); clearTimeout(later); cameraOff(); s = blank(); hold.clear(); const mine = visit;
    if (!words.ready) return show('closed');
    if (shop && shop.waiver) show('buy'); else show('wait');
    let r; try { r = await api('price', {}); } catch { r = {}; }           // a new price or waiver shows for the next person
    if (mine !== visit) return; const was = shop && shop.price;
    if (r.price && r.waiver) { shop = r; if (now === 'wait' || (now === 'buy' && was !== r.price)) show('buy'); } else if (now === 'wait' || now === 'buy') { shop = null; show('closed'); }
  }
  const emailOk = () => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email.trim());
  const cardOk = () => { const n = s.number.replace(/\D/g, ''); return n.length >= 13 && /^\d\d\/\d\d$/.test(s.expiry) && /^\d{3,4}$/.test(s.cvv) && !!s.cardName.trim(); };
  function refresh() { if (now === 'card') $('[data-do="charge"]').disabled = !cardOk(); if (now === 'details') $('[data-do="photo"]').disabled = !(s.firstName.trim() && s.lastName.trim() && emailOk() && s.agreed); }
  function say(screen, msg) { s.msg = msg; show(screen); s.msg = ''; }
  async function ask(route, body, waiting, after) {
    if (busy) return; busy = true; const mine = visit; if (waiting) say('wait', waiting);
    let r; try { r = await api(route, body); } catch { r = { error: 'offline' }; }
    if (mine !== visit) return; busy = false; after(r || {});
  }

  // ---------- camera: on when they reach the photo step, off as soon as the photo is taken ----------
  function cameraOff() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; }
  async function cameraOn() {
    const mine = visit; s.photo = s.rule = ''; show('photo');
    try { const got = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 } }, audio: false }); if (mine !== visit || now !== 'photo' || s.photo) return got.getTracks().forEach((t) => t.stop()); cameraOff(); stream = got; show('photo'); }
    catch { if (mine === visit && now === 'photo' && !s.photo) { s.noCamera = true; say('photo', madeUpPhoto ? 'The camera isn\u2019t available here.' : 'The camera isn\u2019t working. Reception can take your photo.'); } }
  }
  function snap() {
    const v = $('video'); if (!v || !v.videoWidth) return; const c = document.createElement('canvas'), side = Math.min(v.videoWidth, v.videoHeight);
    c.width = c.height = 720; c.getContext('2d').drawImage(v, (v.videoWidth - side) / 2, (v.videoHeight - side) / 2, side, side, 0, 0, 720, 720);
    s.photo = c.toDataURL('image/jpeg', .85); cameraOff();
    // A small copy is checked against the photo rules straight away. If the check can't be reached, the photo is fine as it is.
    const small = document.createElement('canvas'); small.width = small.height = 448; small.getContext('2d').drawImage(c, 0, 0, 448, 448);
    ask('photo', { photo: small.toDataURL('image/jpeg', .85) }, 'Checking your photo', (r) => { if (r.ok === false && r.reason) { s.rule = r.reason; s.tries++; } show('photo'); });
  }
  const OTHER = 'That email is on file under a different name. Use the name on your profile, or another email.';
  // The name and email are checked before the photo, so nobody takes one for nothing.
  function toPhoto() { ask('who', { firstName: s.firstName, lastName: s.lastName, email: s.email }, 'One moment', (r) => { if (r.error === 'other_name') say('details', OTHER); else if (r.error === 'bad_input') say('details', 'Check your name and email.'); else cameraOn(); }); }
  function ding() { try { const a = ding.a || (ding.a = new (window.AudioContext || window.webkitAudioContext)()); a.resume(); [880, 1320].forEach((f, i) => { const o = a.createOscillator(), g = a.createGain(), t = a.currentTime + i * .14; o.frequency.value = f; g.gain.setValueAtTime(.18, t); g.gain.exponentialRampToValueAtTime(.001, t + .4); o.connect(g).connect(a.destination); o.start(t); o.stop(t + .42); }); } catch { /* no sound */ } }

  // ---------- paying: the card reader does the card. This screen only waits for its answer ----------
  let lost = 0;
  function startPay() { lost = 0; s.msg = ''; if (s.how !== 'phone') show('pay'); ask('pay', { ticket: s.ticket }, s.how === 'phone' ? 'One moment' : '', (r) => { if (r.open) ready(r, ''); else if (r.state) answer(r); else show('unsure'); }); }
  // On an iPhone the card is tapped in Square's app. What's needed to carry on is kept on the phone until this person is done.
  let looks = 0;
  function ready(r, msg) { s.link = r.open; s.ref = r.ref; s.txn = ''; s.opened = false; say('pay', msg); }
  function openSquare() { s.opened = true; looks = 0; hold.save({ ticket: s.ticket, ref: s.ref, firstName: s.firstName, price: shop.price, at: Date.now() }); show('pay'); poll = setTimeout(check, deskPollMs); openPay(s.link); }
  function comeBack(b) {
    clearTimeout(poll); if (busy) { poll = setTimeout(() => comeBack(b), 50); return; }
    looks = 0; const code = b && b.error_code;
    if (!b || b.state !== s.ref || code === 'could_not_perform') { show('pay'); return check(); }   // still open in Square, or the page was only reloaded
    if (b.status === 'ok') { s.txn = b.transaction_id || ''; s.told = true; say('wait', 'Checking your payment'); return check(); }
    ask('pay', { ticket: s.ticket, said: 'cancelled' }, 'One moment', (r) => { if (r.open) ready(r, code === 'payment_canceled' ? 'That was cancelled. You haven\u2019t been charged.' : 'Square couldn\u2019t take the payment. You haven\u2019t been charged. Try again, or see reception.'); else if (r.state) answer(r); else show('unsure'); });
  }
  function answer(r) {
    clearTimeout(poll);
    if (r.state === 'waiting' && s.told && ++looks > 15) show('unsure');   // Square says paid, but this server can't find it
    else if (r.state === 'waiting') { lost = 0; poll = setTimeout(check, s.how === 'reader' || s.told ? pollMs : deskPollMs); }
    else if (r.state === 'declined' && s.charged) { s.charged = false; s.cvv = madeUpCard ? s.cvv : ''; say('card', 'That card was declined. You haven\u2019t been charged. Try another card, or see reception.'); poll = setTimeout(check, deskPollMs); }
    else if (r.state === 'unsure') show('unsure');
    else if (r.state === 'declined') say('pay', 'That didn\u2019t go through. You haven\u2019t been charged.');
    else if (r.state === 'reader_off') say('pay', 'The card reader isn\u2019t answering. You haven\u2019t been charged.');
    else if (r.state === 'welcome') { hold.clear(); show('welcome'); ding(); }
    else if (r.state === 'paid_see_reception') show('paidhelp');
    else if (r.state === 'cancelled') restart();
    else if (++lost < 5) poll = setTimeout(check, pollMs * 2); else show('unsure');
  }
  // A press that lands while the screen is asking the server waits its turn, so it's never lost.
  let later = null; const soon = (what) => { clearTimeout(later); later = setTimeout(what, 50); };
  // A typed card goes straight to Mindbody through this app's server, and is wiped from this screen as soon as there's an answer.
  function charge() {
    if (!paying()) return; clearTimeout(poll); if (busy) return soon(charge);
    const c = { number: s.number, expiry: s.expiry, cvv: s.cvv, name: s.cardName }; s.charged = true;
    ask('card', { ticket: s.ticket, ...c }, 'Paying. Please wait', (r) => {
      if (r.error === 'bad_card') { s.charged = false; say('card', 'Check the card details.'); poll = setTimeout(check, deskPollMs); return; }
      if (!r.state) return show('unsure'); s.number = s.expiry = s.cvv = ''; if (madeUpCard) Object.assign(s, madeUpCard); answer(r); });
  }
  function check() { if (busy) { poll = setTimeout(check, 200); return; } ask('paid', { ticket: s.ticket, ...(s.txn ? { txn: s.txn } : {}) }, '', answer); }
  function stop() { if (!paying()) return; clearTimeout(poll); if (busy) return soon(stop); ask('cancel', { ticket: s.ticket }, 'One moment', (r) => r.state ? answer(r) : show('unsure')); }

  const DO = {
    restart, start: () => show('details'), read: () => show('read'), back: () => show('details'), camera: cameraOn, snap, photo: toPhoto,
    madeup: () => { cameraOff(); s.rule = ''; s.photo = madeUpPhoto(); show('photo'); },
    order: () => { cameraOff(); ask('order', { firstName: s.firstName, lastName: s.lastName, email: s.email, agreed: s.agreed, waiverVersion: shop.waiver.version, ...(s.photo ? { photo: s.photo } : {}) }, 'One moment', (r) => {
      if (r.result === 'pay') { s.ticket = r.ticket; s.how = r.how; s.scan = r.link || ''; s.photo = ''; shop.price = r.price; startPay(); } else if (r.error === 'other_name') say('details', OTHER); else if (r.error === 'bad_input') say('details', 'Check your name and email.'); else show('reception'); }); },
    again: startPay, stop, openpay: openSquare,
    tap: () => demoPay(),
    typecard: () => { if (madeUpCard) Object.assign(s, madeUpCard); if (!s.cardName) s.cardName = s.firstName + ' ' + s.lastName; show('card'); }, topay: () => { s.number = s.expiry = s.cvv = ''; show('pay'); }, charge,
    test: async () => { const k = $('#key').value.trim(); let r; say('wait', 'Checking'); try { r = await api('check', {}, k); } catch { r = {}; }
      const bad = r.error === 'bad_key' ? 'That key isn\u2019t right.' : r.error === 'not_configured' ? 'The server isn\u2019t set up yet.' : r.login === undefined ? 'The server didn\u2019t answer.' : !r.login ? 'Mindbody didn\u2019t accept the login.' : !r.price ? 'No price came back from Mindbody.' : !r.waiver ? 'No waiver came back from Mindbody.' : r.needs && r.needs.length ? 'Mindbody also insists on: ' + r.needs.join(', ') + '.' : !r.reader ? 'The card payments aren\u2019t connected.' : !r.reader.online ? 'The card reader is off, or the payment account can\u2019t take cards yet.' : '';
      if (bad) return say('setup', bad); saveKey(k); restart(); }
  };
  root.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b || b.disabled) return; touch(); const act = b.dataset.do; if (act && (!busy || ['restart', 'stop', 'tap', 'typecard', 'topay', 'charge'].includes(act))) DO[act](); });
  root.addEventListener('input', (e) => { const t = e.target; touch(); if (t.id === 'agreed') s.agreed = t.checked; else if (t.id in s) s[t.id] = t.value;
    if (t.id === 'number') t.value = s.number = s.number.replace(/\D/g, '').slice(0, 19).replace(/(.{4})(?=.)/g, '$1 ');
    if (t.id === 'expiry') { const d = s.expiry.replace(/\D/g, '').slice(0, 4); t.value = s.expiry = d.length > 2 ? d.slice(0, 2) + '/' + d.slice(2) : d; }
    refresh(); });
  // Enter moves to the next empty box, then presses the main button.
  root.addEventListener('keydown', (e) => { if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return; e.preventDefault();
    const next = $$('.box input').find((i) => !i.value.trim()); if (next && next !== e.target) return next.focus(); const b = $('.in [data-do]:not(.second):not(.quiet)'); if (b && !b.disabled) b.click(); else e.target.blur(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && !madeUpPhoto && ['details', 'read', 'photo'].includes(now)) restart(); });

  const kept = hasKey && hold.load();
  if (kept && kept.at > Date.now() - 15 * 60000) { shop = { price: kept.price }; s = { ...s, ...kept, how: 'phone', opened: true }; comeBack(back); }
  else if (!hasKey) show('setup'); else restart().then(() => { if (saved && ['details', 'photo'].includes(saved.now) && now === 'buy') { s = { ...s, ...saved.s }; show(saved.now); } });
  return { restart: leave, back: comeBack, fill: (p) => { restart(); if (shop) { s = { ...s, ...p }; show('details'); } }, keep: () => ({ now, s: { ...s, photo: '', ticket: '', msg: '', number: '', expiry: '', cvv: '' } }) };
}
