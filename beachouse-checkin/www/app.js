// Beachouse Check-in: the screens, camera and sounds. The rules (matching, wording, demo people) are in core.js.
//
// A CHECK-IN, STEP BY STEP
//   1. Someone taps "Tap to check in". Only then does the camera come on.              startCheckin()
//   2. The nearest face is turned into numbers, twice in a row to be sure.             readFace()
//   3. They're compared with the Mindbody photos of members who agreed.                BHCore.bestMatch()
//   4. The server says if the membership is active, suspended and so on.               getStatus()
//   5. The answer shows with a sound, the camera goes off and the numbers are dropped. showResult()

const $ = id => document.getElementById(id);
const DEFAULT_SERVER = 'https://beachouse-checkin.matty-462.workers.dev';
const CFG_KEY = 'bh_checkin_cfg_v1';                       // the only thing saved on the iPad: server, kiosk key, staff PIN
localStorage.removeItem('bh_checkin_members_v1');          // version 1.0 saved face numbers here: wipe them
let cfg = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
const faces = BHCore.makeFaces();                          // working memory only
const isDemo = () => !!cfg && cfg.key === BHCore.DEMO_KEY;

const LOOK_FOR = 20000;         // give up after 20 seconds in front of the camera (more tries, same matching rules)
const TIPS_AFTER = 7000;        // show simple tips if it's still trying after 7 seconds
const SERVER_WAIT = 8000;       // give up on the server after 8 seconds, so nobody is left waiting
let screenNow = 'loading';
function show(id) { screenNow = id; document.querySelectorAll('.screen').forEach(s => s.classList.toggle('on', s.id === id)); }

// ---------- sounds (made on the iPad, no files) ----------
let ac = null;
function audio() { if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)(); if (ac.state === 'suspended') ac.resume(); return ac; }
function tone(freq, start, len, type = 'sine', vol = .35, endFreq) {
  const a = audio(), o = a.createOscillator(), g = a.createGain(), t = a.currentTime + start;
  o.type = type; o.frequency.setValueAtTime(freq, t); if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, t + len);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + .03); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
  o.connect(g).connect(a.destination); o.start(t); o.stop(t + len + .05);
}
function soundOk() { tone(880, 0, .18); tone(1320, .16, .35); }
// Loud "wah wah": two falling brassy notes through a sweeping filter.
function soundOwing() {
  const a = audio();
  [[0, 392, 330], [0.55, 330, 220]].forEach(([s, f1, f2], i) => {
    const t = a.currentTime + s, len = i ? .9 : .5;
    const o = a.createOscillator(), o2 = a.createOscillator(), f = a.createBiquadFilter(), g = a.createGain();
    o.type = 'sawtooth'; o2.type = 'square'; o2.detune.value = 8;
    [o, o2].forEach(x => { x.frequency.setValueAtTime(f1, t); x.frequency.exponentialRampToValueAtTime(f2, t + len); });
    f.type = 'lowpass'; f.Q.value = 9; f.frequency.setValueAtTime(400, t); f.frequency.exponentialRampToValueAtTime(2600, t + .12); f.frequency.exponentialRampToValueAtTime(350, t + len);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(.9, t + .05); g.gain.setValueAtTime(.9, t + len - .1); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    o.connect(f); o2.connect(f); f.connect(g).connect(a.destination); o.start(t); o2.start(t); o.stop(t + len + .05); o2.stop(t + len + .05);
  });
}

// ---------- server ----------
async function api(path, body) {
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), SERVER_WAIT);
  try {
    const r = await fetch(cfg.server.replace(/\/$/, '') + '/api/kiosk/' + path, { cache: 'no-store', signal: stop.signal,
      method: body ? 'POST' : 'GET', headers: { 'x-kiosk-key': cfg.key, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (r.ok) return r;
    throw new Error((await r.json().catch(() => ({}))).error || ('http ' + r.status));
  } catch (e) {
    // A failed connection or a timeout isn't an answer from our server
    if (e.name === 'AbortError' || e instanceof TypeError) throw new Error('offline');
    throw e;
  } finally { clearTimeout(t); }
}
async function getStatus(id) {
  if (isDemo()) { const d = BHCore.DEMO.find(x => x.id === id); return { ...d, name: d.name.split(' ')[0] }; }
  try { return await (await api('status?clientId=' + encodeURIComponent(id))).json(); }
  catch (e) {
    if (e.message === 'not_opted_in') { faces.remove(id); return { reason: 'no_match' }; }   // they opted out since the last refresh
    return { reason: e.message === 'offline' ? 'offline' : 'error' };
  }
}

// ---------- camera: on only while someone is using it ----------
let stream = null;
async function cameraOn() {
  stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  $('video').srcObject = stream; await $('video').play().catch(() => {});
}
function cameraOff() { if (stream) stream.getTracks().forEach(t => t.stop()); stream = null; $('video').srcObject = null; }

// ---------- reading a face ----------
const tinyOpts = new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.5 });
const ssdOpts = new faceapi.SsdMobilenetv1Options({ minConfidence: 0.4 });
// Finds the biggest face, cuts it out, and makes numbers from that cut-out only. Anyone behind them is not read.
async function readFace(input, opts) {
  const w = input.videoWidth || input.naturalWidth || input.width, h = input.videoHeight || input.naturalHeight || input.height;
  const found = (await faceapi.detectAllFaces(input, opts)).map(f => f.box).sort((a, b) => b.area - a.area)[0];
  if (!found) return null;
  const pad = found.width * .45, x = Math.max(0, found.x - pad), y = Math.max(0, found.y - pad);
  const c = document.createElement('canvas');
  c.width = Math.round(Math.min(w, found.x + found.width + pad) - x); c.height = Math.round(Math.min(h, found.y + found.height + pad) - y);
  c.getContext('2d').drawImage(input, x, y, c.width, c.height, 0, 0, c.width, c.height);
  const one = await faceapi.detectSingleFace(c, ssdOpts).withFaceLandmarks().withFaceDescriptor();
  return one ? { numbers: Array.from(one.descriptor), size: found.width / w } : null;
}

// ---------- check-in ----------
let looking = 0;                 // goes up by one each time, so an old loop knows to stop
const pause = ms => new Promise(r => setTimeout(r, ms));
// Looks through the camera until `onFace(numbers)` returns something, the time is up, or they cancel.
async function lookFor(title, onFace) {
  const me = ++looking, until = Date.now() + LOOK_FOR;
  show('look'); $('lookTitle').textContent = title; $('lookSub').textContent = 'Move into the circle so we can see your face.'; $('lookTips').style.display = 'none';
  const started = Date.now();
  try { await cameraOn(); }
  catch (e) { if (me !== looking) return 'cancelled'; cameraOff(); return 'no_camera'; }
  let out = null;
  while (me === looking && !out && Date.now() < until) {
    try {
      const f = $('video').readyState >= 2 ? await readFace($('video'), tinyOpts) : null;
      $('camWrap').classList.toggle('seen', !!f);
      if (f && f.size < .16) $('lookSub').textContent = 'Come a little closer.';
      else if (f) { $('lookSub').textContent = 'Hold still\u2026'; out = onFace(f.numbers); }
      else $('lookSub').textContent = tooDark($('video')) ? 'It\u2019s a bit dark. Turn towards the light.' : 'Move into the circle so we can see your face.';
      if (!out && Date.now() - started > TIPS_AFTER) $('lookTips').style.display = '';
    } catch (e) { console.log('look', e.message); }
    await pause(120);
  }
  if (me !== looking) return 'cancelled';
  cameraOff(); $('camWrap').classList.remove('seen'); $('lookTips').style.display = 'none';
  return out;
}
// Average brightness of a tiny copy of the camera picture, to tell people when it's too dark.
const shade = document.createElement('canvas'); shade.width = 32; shade.height = 18;
function tooDark(v) {
  try { if (v.readyState < 2) return false; const c = shade.getContext('2d', { willReadFrequently: true }); c.drawImage(v, 0, 0, 32, 18);
    const px = c.getImageData(0, 0, 32, 18).data; let sum = 0; for (let i = 0; i < px.length; i += 4) sum += px[i] * .3 + px[i + 1] * .59 + px[i + 2] * .11;
    return sum / (px.length / 4) < 55; } catch (e) { return false; }
}
$('lookCancel').onclick = () => { looking++; cameraOff(); afterLook(); };
let afterLook = () => goHome();

async function startCheckin() {
  if (screenNow !== 'home') return;
  audio(); afterLook = goHome;                              // the tap also lets the iPad play sounds
  let last = null, busyFor = null;
  const member = await lookFor('Look at the camera', numbers => {
    const m = BHCore.bestMatch(numbers, faces.all());
    if (m && last === m.id) return (busyFor = m);           // two looks in a row agree
    last = m ? m.id : null; return null;
  });
  if (member === 'cancelled') return;
  if (member === 'no_camera') return showResult({ kind: 'desk', sound: 'none', title: 'The camera is off', sub: 'Please check in at reception.' });
  if (!member) return showResult({ ...BHCore.verdict({ reason: 'no_match' }), retry: true });
  $('lookSub').textContent = 'Checking your membership\u2026';
  showResult(BHCore.verdict(await getStatus(busyFor.id)));
}
$('checkBtn').onclick = startCheckin;

function showResult(v) {
  $('result').className = 'screen ' + v.kind; show('result');
  $('resMark').textContent = { ok: '✓', stop: '✕', desk: '' }[v.kind];
  $('resTitle').textContent = v.title; $('resSub').textContent = v.sub;
  $('resAgain').style.display = v.retry ? '' : 'none';
  if (v.sound === 'ding') soundOk(); else if (v.sound === 'buzz') soundOwing();
  const shown = ++resultNo;
  setTimeout(() => { if (screenNow === 'result' && shown === resultNo) goHome(); }, v.kind === 'ok' ? 3000 : v.retry ? 8000 : 5000);
}
let resultNo = 0;
// "We couldn't match your face": one tap to try again straight away
$('againBtn').onclick = () => { if (screenNow !== 'result') return; resultNo++; show('home'); startCheckin(); };
function goHome() { clearTimeout(staffTimer); cameraOff(); show('home'); homeNote(); refreshFaces(); }

// ---------- turning Mindbody photos into faces (in working memory) ----------
// Runs when the app opens and every 10 minutes while nobody is using it. New opt-ins are added, opt-outs dropped.
let refreshing = false, lastSync = 0;
function homeNote() {
  const left = faces.todo().length;
  $('homeNote').textContent = isDemo() ? 'Demo mode: made-up members only.' : left ? 'Getting ready: ' + left + ' photo' + (left === 1 ? '' : 's') + ' to go.' : '';
}
async function faceFromPhoto(id) {
  const blob = await (await api('photo?clientId=' + encodeURIComponent(id))).blob();
  const f = await readFace(await faceapi.bufferToImage(blob), ssdOpts);
  return f ? { face: f.numbers, problem: '' } : { face: null, problem: 'no_face' };
}
async function loadFace(id) {
  let got;
  try { got = await faceFromPhoto(id); }
  catch (e) { if (e.message !== 'no_photo') throw e; got = { face: null, problem: 'no_photo' }; }
  if (faces.get(id)) faces.set({ id, ...got, madeAt: Date.now() });
  return got;
}
async function refreshFaces() {
  if (refreshing || !cfg || isDemo()) return;
  refreshing = true;
  try {
    if (Date.now() - lastSync > 10 * 60000) { faces.sync((await (await api('members')).json()).members); lastSync = Date.now(); }
    for (const m of faces.todo()) {
      if (screenNow !== 'home') break;                      // someone is using the iPad: carry on when they're done
      await loadFace(m.id); homeNote(); await pause(30);
    }
  } catch (e) { console.log('refresh', e.message); }
  refreshing = false; homeNote();
}
setInterval(() => { if (screenNow === 'home') refreshFaces(); }, 60000);

// ---------- staff menu: hold the BEACHOUSE logo for 2 seconds ----------
let holdT = null, staffTimer = null;
['touchstart', 'mousedown'].forEach(e => $('brand').addEventListener(e, () => { clearTimeout(holdT); holdT = setTimeout(openPin, 2000); }, { passive: true }));
['touchend', 'mouseup'].forEach(e => $('brand').addEventListener(e, () => clearTimeout(holdT)));
let pinEntry = '', pinFails = 0, pinLockUntil = 0;
function openPin() { if (!cfg || screenNow !== 'home') return; pinEntry = ''; $('pinDots').textContent = ''; show('pin'); staffIdle(); }
['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'].forEach(k => {
  const b = document.createElement('button'); b.textContent = k; if (!k) b.style.visibility = 'hidden';
  b.onclick = () => {
    if (Date.now() < pinLockUntil) return;
    if (k === '⌫') pinEntry = pinEntry.slice(0, -1); else pinEntry += k;
    $('pinDots').textContent = '•'.repeat(pinEntry.length);
    if (pinEntry.length < String(cfg.pin).length) return;
    if (pinEntry === String(cfg.pin)) { pinFails = 0; openStaff(); return; }
    pinEntry = ''; $('pinDots').textContent = 'Wrong PIN';
    if (++pinFails >= 5) { pinLockUntil = Date.now() + 60000; pinFails = 0; }
  };
  $('pinPad').appendChild(b);
});
$('pinCancel').onclick = goHome;
// Two minutes without a touch closes the staff menu
const STAFF_SCREENS = ['pin', 'staff', 'search', 'consent', 'check', 'members'];
function staffIdle() { clearTimeout(staffTimer); staffTimer = setTimeout(() => { if (STAFF_SCREENS.includes(screenNow)) goHome(); }, 120000); }
['touchstart', 'mousedown'].forEach(e => document.addEventListener(e, () => { if (STAFF_SCREENS.includes(screenNow)) staffIdle(); }, { passive: true }));
function openStaff(note) {
  staffIdle(); show('staff');
  const n = faces.all().length; $('staffNote').textContent = note || (n + ' member' + (n === 1 ? '' : 's') + ' can use face check-in.');
}
$('staffExit').onclick = goHome;
$('testOk').onclick = soundOk; $('testBad').onclick = soundOwing;
$('goSetup').onclick = () => openSetup();

// ---------- setting up a member: they agree, then we try it once ----------
let picked = null, qT = null;
$('goEnrol').onclick = () => { $('q').value = ''; $('results').innerHTML = ''; show('search'); if (isDemo()) doSearch(); else $('q').focus(); };
$('searchBack').onclick = () => openStaff();
$('q').addEventListener('input', () => { clearTimeout(qT); qT = setTimeout(doSearch, 350); });
function row(title, small, btnText, onTap, cls) {
  const r = document.createElement('div'); r.className = 'row';
  const t = document.createElement('div'); t.textContent = title;
  const s = document.createElement('small'); s.textContent = small; t.appendChild(s); r.appendChild(t);
  if (btnText) { const b = document.createElement('button'); b.textContent = btnText; if (cls) b.className = cls; b.onclick = () => onTap(b); r.appendChild(b); }
  return r;
}
async function doSearch() {
  const q = $('q').value.trim(), box = $('results');
  if (q.length < 2 && !isDemo()) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="row">Searching…</div>';
  try {
    const clients = isDemo() ? BHCore.DEMO : (await (await api('search?q=' + encodeURIComponent(q))).json()).clients;
    if (q !== $('q').value.trim()) return;                  // they've typed more since
    box.innerHTML = clients.length ? '' : '<div class="row">No one found in Mindbody.</div>';
    clients.forEach(c => {
      if (c.tooYoung) return box.append(row(c.name, 'Under 18: check in at reception'));
      const already = faces.get(c.id) ? 'already agreed' : '', noPhoto = !isDemo() && !c.hasPhoto ? 'no Mindbody photo yet' : '';
      box.append(row(c.name, [c.hint, already, noPhoto].filter(Boolean).join(' \u00b7 '), 'Choose', () => { picked = c; $('consentName').textContent = 'Face check-in for ' + c.name.split(' ')[0]; show('consent'); }));
    });
  } catch (e) { box.innerHTML = '<div class="row">Couldn\u2019t reach Mindbody.</div>'; }
}
$('consentNo').onclick = () => { picked = null; openStaff(); };
$('consentYes').onclick = async () => {
  if ($('consentYes').disabled || !picked) return;
  $('consentYes').disabled = true;
  try {
    if (!isDemo()) { const r = await (await api('optin', { clientId: picked.id })).json(); picked.hasPhoto = r.hasPhoto; }
    else faces.clear();                                     // demo: one made-up person at a time, since they all use your face
    faces.set({ id: picked.id, name: picked.name, hasPhoto: picked.hasPhoto });
    tryMember();
  } catch (e) { openStaff(e.message === 'too_young' ? 'Not set up: they\u2019re under 18.' : 'Not set up: couldn\u2019t reach the server. Please try again.'); }
  $('consentYes').disabled = false;
};
async function tryMember() {
  const m = picked; afterLook = () => checkScreen(m, 'unsure', 'Not tried yet.');
  let onFile = null;
  if (isDemo()) {   // demo: there is no Mindbody photo, so the first look stands in for it
    const first = await lookFor('Demo: this look stands in for the Mindbody photo', n => n);
    if (first === 'cancelled') return;
    if (Array.isArray(first)) faces.set({ id: m.id, face: onFile = first, madeAt: Date.now() });
    return checkScreen(m, onFile ? 'match' : 'different', onFile ? 'Ready. Go back to check-in and tap the button.' : 'Couldn\u2019t see a face. Try again.');
  }
  try { const got = m.hasPhoto ? await loadFace(m.id) : { problem: 'no_photo' }; onFile = got.face;
    if (!onFile) return checkScreen(m, 'different', got.problem === 'no_face' ? 'Their Mindbody photo has no clear face. Take a new one in Mindbody, then tap Try again.' : 'They have no Mindbody photo. Add one in Mindbody, then tap Try again.');
  } catch (e) { return checkScreen(m, 'unsure', 'Couldn\u2019t load their Mindbody photo. Try again.'); }
  let best = Infinity;
  const ok = await lookFor('Look at the camera', n => { best = Math.min(best, BHCore.distance(n, onFile)); return best <= BHCore.MATCH; });
  if (ok === 'cancelled') return;
  if (ok === 'no_camera') return checkScreen(m, 'unsure', 'The camera is off. Allow it in the iPad\u2019s Settings > Beachouse Check-in.');
  if (!ok) return checkScreen(m, 'different', 'Check you chose the right person and see their ID. If it is them, take a new Mindbody photo and try again.');
  const alike = faces.all().find(o => o.id !== String(m.id) && o.face && BHCore.distance(o.face, onFile) - best < BHCore.CLEAR_GAP);
  checkScreen(m, alike ? 'unsure' : 'match', alike ? 'They look a lot like another member, so the iPad may send them to reception.' : 'Ready to use.');
}
function checkScreen(m, verdict, note) {
  show('check'); staffIdle(); $('checkName').textContent = m.name;
  const pill = document.createElement('span'); pill.className = 'pill ' + verdict;
  pill.textContent = { match: 'Matches their photo', unsure: 'Not sure', different: 'No match with their photo' }[verdict];
  $('checkPill').replaceChildren(pill); $('checkNote').textContent = note;
}
$('checkDone').onclick = () => { const who = picked.name; picked = null; openStaff(who + ' has agreed to face check-in.'); };
$('checkRetry').onclick = async () => {
  if (!isDemo()) try { picked.hasPhoto = (await (await api('optin', { clientId: picked.id })).json()).hasPhoto; faces.set({ id: picked.id, hasPhoto: picked.hasPhoto }); } catch (e) { return checkScreen(picked, 'unsure', 'Couldn\u2019t reach the server.'); }
  tryMember();
};
$('checkRemove').onclick = async () => { const m = picked; if (await removeMember(m.id)) { picked = null; openStaff(m.name + ' has been removed.'); } else checkScreen(m, 'unsure', 'Couldn\u2019t reach the server, so they\u2019re not removed yet. Try again.'); };
async function removeMember(id) {
  try { if (!isDemo()) await api('optout', { clientId: id }); faces.remove(id); return true; } catch (e) { return false; }
}

// ---------- member list ----------
$('goMembers').onclick = () => { $('mq').value = ''; renderMembers(); show('members'); };
$('mq').addEventListener('input', renderMembers);
$('membersBack').onclick = () => openStaff();
function renderMembers() {
  const f = $('mq').value.trim().toLowerCase(), all = faces.all().sort((a, b) => a.name.localeCompare(b.name));
  $('membersTitle').textContent = all.length + ' member' + (all.length === 1 ? '' : 's') + ' agreed to face check-in';
  $('memberList').replaceChildren(...all.filter(m => !f || m.name.toLowerCase().includes(f)).map(m => {
    const state = m.face ? 'Ready' : m.problem === 'no_face' ? 'Mindbody photo has no clear face' : !m.hasPhoto || m.problem === 'no_photo' ? 'No Mindbody photo' : 'Loading photo';
    return row(m.name, state + (m.agreedAt ? ' \u00b7 agreed ' + new Date(m.agreedAt).toLocaleDateString('en-AU') : ''), 'Remove', async b => {
      if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = 'Tap again to remove'; return; }
      b.disabled = true; if (await removeMember(m.id)) renderMembers(); else { b.disabled = false; b.textContent = 'Couldn\u2019t remove, try again'; }
    }, 'danger');
  }));
}

// ---------- setup ----------
function openSetup() {
  show('setup');
  $('cfgServer').value = (cfg && cfg.server) || DEFAULT_SERVER; $('cfgKey').value = (cfg && cfg.key) || ''; $('cfgPin').value = '';
  $('cfgMsg').textContent = cfg ? 'Leave the PIN empty to keep the current one.' : '';
}
$('cfgSave').onclick = async () => {
  const next = { server: $('cfgServer').value.trim() || DEFAULT_SERVER, key: $('cfgKey').value.trim(), pin: $('cfgPin').value.trim() || (cfg && cfg.pin) };
  if (!/^\d{4,8}$/.test(String(next.pin || ''))) { $('cfgMsg').textContent = 'Choose a staff PIN of 4 to 8 digits.'; return; }
  if (!next.key) { $('cfgMsg').textContent = 'Enter the kiosk key.'; return; }
  $('cfgMsg').textContent = 'Testing…';
  const old = cfg; cfg = next;
  try {
    if (!isDemo()) await api('ping');
    localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); faces.clear(); lastSync = 0;
    $('cfgMsg').textContent = isDemo() ? 'Demo mode.' : 'Connected to Mindbody.'; setTimeout(goHome, 600);
  } catch (e) { cfg = old; $('cfgMsg').textContent = 'Couldn\u2019t connect: ' + e.message + '. Check the server and kiosk key.'; }
};

// ---------- start ----------
(async () => {
  try {
    await faceapi.tf.setBackend('webgl').catch(() => faceapi.tf.setBackend('cpu')); await faceapi.tf.ready();
    await Promise.all(['tinyFaceDetector', 'ssdMobilenetv1', 'faceLandmark68Net', 'faceRecognitionNet'].map(n => faceapi.nets[n].loadFromUri('models')));
    if (cfg) goHome(); else openSetup();
  } catch (e) { $('loadMsg').textContent = 'Couldn\u2019t load face check-in: ' + e.message; }
})();
