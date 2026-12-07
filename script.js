/* =====================================================================
   DropLink v3 – one Connect screen, two-way P2P files, link relay, chat,
   calls and location (PeerJS / WebRTC). No file ever touches a server;
   PeerJS's public server only helps two browsers find each other.

   Every device registers its own code as a PeerJS ID, so any device can
   host (others dial its code) and join (it dials someone else's code).

   Messages over each data connection:
     {t:'offer',id,name,size,mime,via} {t:'accept',id} {t:'decline',id,reason}
     {t:'chunk',id,data} {t:'done',id,size} {t:'cancel',id}
     {t:'chat',kind:'msg'|'snippet'|'loc',...}
     {t:'call',video} {t:'call-end'|'call-decline'|'call-busy'}
     {t:'rules',rules} {t:'kick'}            (admin room only)
   ===================================================================== */

// Optional PeerJS settings, e.g. a TURN server for strict networks:
// window.PEER_OPTIONS = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'turn:HOST', username: 'u', credential: 'p' }] } };
const PEER_OPTIONS = window.PEER_OPTIONS || {};
const PREFIX = 'droplink-v1-';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no look-alikes
const CHUNK = 64 * 1024;
const MAX_BUFFER = 1024 * 1024;                         // back-pressure: pause when 1 MB is queued
const BIG = 500 * 1024 * 1024;                          // above this, Chrome/Edge stream straight to a file
const PART = 8 * 1024 * 1024;                           // otherwise data is grouped into 8 MB Blobs
const MB = 1024 * 1024;
const EMPTY_REQ = 'Requests to send you a file will appear here.';

/* ---------------------------------------------------------------------
   RESERVED CODES (never shown in the UI).
   Only salted SHA-256 hashes live here, not the codes themselves.
   The three below are placeholders for one Super Admin and two Static Users.
   REPLACE THEM with your own (generate a hash for each code):
   open any https page's browser console and run

     const h=async c=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('droplink-static-v1'+c)))].map(b=>b.toString(16).padStart(2,'0')).join('');
     h('YOURCODE').then(console.log)

   then paste the result as a key below. Codes are 6-12 letters/digits. Use a long,
   random admin code: this is client-side only, so its secrecy is its only protection.
   --------------------------------------------------------------------- */
const SALT = 'droplink-static-v1';
const RESERVED = {
  '3258f25029987d4ba56ad78138ecca77799b014866985f4d715a7e213da4b993': 'admin',   // Super Admin
  '567dd446dadc5e96ea39ffebb392cd80f1511ba2f4313e97a2662ebfbd6b637e': 'user',    // Static User 1
  '4c621027d919957e67c6dc6ea5e1f696b36d5195370c2c46bff29dc0775505ba': 'user',    // Static User 2
};
async function hashCode(c) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SALT + c));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const roleOf = async (code) => (crypto.subtle && code ? RESERVED[await hashCode(code)] : null) || null;

const MIRROR_REMOTE = true;   // mirror the other person's video when they use their front camera (never for screen shares)
const TITLE0 = 'DropLink';
const DEFAULT_RULES = { title: TITLE0, banner: '', files: true, link: true, calls: true, maxFileMB: 0 };

/* ---------- State ---------- */
const $ = (id) => document.getElementById(id);
let peer = null, myCode = '', myRole = null, startToken = 0, peerCounter = 0;
let completedFlag = false, unread = 0, activeTab = 'files', curTitle = TITLE0, codeShown = true;
let myRules = { ...DEFAULT_RULES }, targetId = '', pending = null, pendingJoin = '', nextId = 1;
const peers = new Map();       // remote peer id -> {conn,no,label,code,dir,since,isAdminHost,rules,queue,pumping,net,roleP,unread}
const incoming = new Map();    // "peerId:fileId" -> receive state
const outgoing = new Map();    // fileId -> send state
const isAdmin = () => myRole === 'admin';
const target = () => peers.get(targetId) || null;

/* ---------- Helpers ---------- */
const fmtSize = (b) => {
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return b.toFixed(b < 10 ? 2 : 1) + ' ' + u[i];
};
const sz = (s) => (s >= 0 ? fmtSize(s) : 'Size unknown');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const genCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => ALPHABET[n % 32]).join('');
const shareLink = (code) => `${location.origin}${location.pathname}?code=${code}`;
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

// Smart code reader: accepts "XYZ123", a share link or messy pasted text
function extractCode(s) {
  const m = String(s).match(/[?&](?:code|host)=([A-Za-z0-9]{6,12})/);
  return m ? m[1].toUpperCase() : String(s).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}
function kindOf(name) {
  const e = (name.split('.').pop() || '').toLowerCase();
  const g = { img: 'png jpg jpeg gif webp svg heic bmp', vid: 'mp4 mov mkv webm avi', aud: 'mp3 wav flac m4a ogg',
    doc: 'pdf doc docx txt ppt pptx xls xlsx csv md', zip: 'zip rar 7z tar gz', code: 'js ts html css json py java c cpp' };
  return Object.keys(g).find((k) => g[k].split(' ').includes(e)) || 'other';
}
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 4500);
}
async function copy(text, ok) {
  try { await navigator.clipboard.writeText(text); toast(ok); }
  catch { toast('Copy failed. Select the text and copy it manually.'); }
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;     // textContent keeps remote text safe
  return e;
}
function addItem(list, li) { list.querySelector('.empty')?.remove(); list.appendChild(li); }
function checkEmpty(list, msg) { if (!list.children.length) addItem(list, el('li', 'empty', msg)); }
const stopStream = (st) => st && st.getTracks().forEach((t) => t.stop());

/* ---------- Status badge ---------- */
const labels = { disconnected: 'Disconnected', waiting: 'Waiting for peers', connected: 'Connected', transferring: 'Transferring', completed: 'Completed' };
function setStatus(s) { const b = $('status'); b.className = 'badge s-' + s; b.textContent = labels[s]; }
let wake = null;
async function keepAwake(on) {
  try {
    if (on && !wake && navigator.wakeLock) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => (wake = null)); }
    else if (!on && wake) { await wake.release(); wake = null; }
  } catch { /* unsupported or denied */ }
}
function refreshStatus() {
  const online = !!myCode;
  const active = [...incoming.values()].some((x) => !x.finished) || [...outgoing.values()].some((x) => x.state === 'sending');
  keepAwake(online && (active || !!call));
  if (!online) return setStatus('disconnected');
  if (active) return setStatus('transferring');
  if (completedFlag) return setStatus('completed');
  setStatus(peers.size ? 'connected' : 'waiting');
}

/* ---------- Background alerts and ringtone ---------- */
function notify(title, body, tag) {                      // only when the tab is in the background and permission was granted
  if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
  try { const n = new Notification(title, { body, tag }); n.onclick = () => { window.focus(); n.close(); }; } catch { /* needs a service worker on some browsers */ }
}
let ringCtx = null, ringTimer = null;
document.addEventListener('pointerdown', () => {         // browsers only allow sound after a tap
  try { ringCtx = ringCtx || new (window.AudioContext || window.webkitAudioContext)(); ringCtx.resume(); } catch { /* no audio */ }
}, { once: true });
function startRing(kind) {                               // 'in' = loud two-tone ring + vibration, 'out' = soft ringback
  stopRing();
  try {
    ringCtx = ringCtx || new (window.AudioContext || window.webkitAudioContext)(); ringCtx.resume();
    const tone = (f, at, vol) => {
      const o = ringCtx.createOscillator(), g = ringCtx.createGain(), t = ringCtx.currentTime + at;
      o.frequency.value = f; g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.03); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
      o.connect(g); g.connect(ringCtx.destination); o.start(t); o.stop(t + 0.4);
    };
    const cycle = () => {
      if (kind === 'in') { tone(660, 0, 0.25); tone(880, 0.45, 0.25); if (navigator.vibrate) navigator.vibrate([400, 200, 400]); }
      else tone(440, 0, 0.1);
    };
    cycle(); ringTimer = setInterval(cycle, kind === 'in' ? 2000 : 3000);
  } catch { /* audio not available */ }
}
function stopRing() { clearInterval(ringTimer); ringTimer = null; if (navigator.vibrate) navigator.vibrate(0); }

/* ---------- Admin audit log (metadata only: never message text or file contents) ---------- */
const auditLog = [];
function audit(kind, who, text) {
  if (!isAdmin()) return;
  auditLog.unshift({ ts: Date.now(), kind, who, text });
  if (auditLog.length > 500) auditLog.pop();
  renderAudit();
}
function renderAudit() {
  const ul = $('auditList'); ul.innerHTML = '';
  auditLog.slice(0, 120).forEach((a) => {
    const li = el('li'); li.append(el('div', 'meta', `${fmtTime(a.ts)} · ${a.who} · ${a.kind}`), el('div', '', a.text)); ul.append(li);
  });
  checkEmpty(ul, 'Activity will appear here.');
}

/* ---------- Transfer row (progress, speed, thumbnail) ---------- */
function makeRow(list, name, size, note) {
  const li = el('li');
  const top = el('div', 'row'), file = el('div', 'file'), info = el('div');
  info.append(el('div', 'fname', name), el('div', 'meta', sz(size)));
  file.append(el('span', 'ext ' + kindOf(name), name.includes('.') ? name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE'), info);
  const state = el('span', 'meta', note);
  top.append(file, state);
  const bar = el('div', 'bar'), fill = el('i'); bar.appendChild(fill);
  const stats = el('div', 'meta');
  li.append(top, bar, stats); addItem(list, li);
  let start = 0, last = 0;
  return {
    begin() { start = performance.now(); state.textContent = 'Transferring'; if (size < 0) bar.classList.add('busy'); },
    update(done) {                                   // repaint ~10x per second
      const now = performance.now();
      if (now - last < 100 && !(size >= 0 && done >= size)) return;
      last = now;
      const speed = fmtSize(done / Math.max((now - start) / 1000, 0.001)) + '/s';
      if (size < 0) { stats.textContent = `${fmtSize(done)} · ${speed}`; return; }
      const pct = size ? Math.min(100, Math.floor((done / size) * 100)) : 100;
      fill.style.width = pct + '%';
      stats.textContent = `${pct}% · ${fmtSize(done)} of ${fmtSize(size)} · ${speed}`;
    },
    finish(msg) { bar.classList.remove('busy'); bar.classList.add('done'); fill.style.width = '100%'; state.textContent = msg; stats.textContent = ''; },
    fail(msg) { bar.classList.remove('busy'); bar.classList.add('fail'); state.textContent = msg; },
    note(msg) { state.textContent = msg; },
    preview(url) { const i = el('img', 'thumb'); i.src = url; i.alt = name; li.appendChild(i); },
  };
}

/* =====================================================================
   Chat (one thread per peer; the "Send to" selector chooses which is shown)
   ===================================================================== */
let nextMsgId = 1;
function Chat(root, onSend, onTyping, onVoice) {
  const threads = new Map(); let cur = null, lastTyping = 0, typingTimer = null, rec = null;
  const log = el('div', 'log'), typing = el('div', 'typing'), ta = el('textarea');
  typing.hidden = true; ta.rows = 2; ta.placeholder = 'Write a message…';
  const mk = (txt, cls) => { const b = el('button', 'btn ' + cls, txt); b.type = 'button'; return b; };
  const bRec = mk('Voice note', ''), bCancel = mk('Cancel', 'decline'), bSnip = mk('Share as text', ''), bSend = mk('Send', 'primary');
  bCancel.hidden = true;
  const acts = el('div', 'actions'); acts.append(bRec, bCancel, bSnip, bSend);
  const form = el('div', 'composer'); form.append(ta, acts);
  root.append(log, typing, form);
  const RANK = { sent: 0, delivered: 1, read: 2 };

  const bubble = (m) => {
    if (m.kind === 'sys') return el('div', 'sys', m.text);                       // call log lines
    const b = el('div', 'bubble ' + (m.mine ? 'mine' : 'theirs'));
    if (m.kind === 'snippet') {
      const c = el('button', 'mini', 'Copy'); c.type = 'button'; c.onclick = () => copy(m.text, 'Text copied');
      b.append(el('pre', '', m.text), c);
    } else if (m.kind === 'loc') {
      const lk = (txt, href) => { const a = el('a', 'maplink', txt); a.href = href; a.target = '_blank'; a.rel = 'noopener'; return a; };
      b.append(el('strong', '', m.live ? 'Live location' : 'Location'),
        el('div', 'meta', `${m.lat.toFixed(5)}, ${m.lon.toFixed(5)} · accuracy ${Math.round(m.acc)} m`),
        lk('OpenStreetMap', `https://www.openstreetmap.org/?mlat=${m.lat}&mlon=${m.lon}#map=16/${m.lat}/${m.lon}`),
        lk('Google Maps', `https://www.google.com/maps?q=${m.lat},${m.lon}`));
    } else if (m.kind === 'voice') {
      const a = el('audio'); a.controls = true; a.preload = 'metadata'; a.src = m.url;
      b.append(a, el('div', 'meta', `Voice note · ${m.dur} s`));
    } else b.append(el('span', '', m.text));
    const tm = el('time', '', m.time);
    if (m.mine && m.id) tm.append(' ', el('span', 'tick ' + m.status, m.status === 'sent' ? '✓' : '✓✓'));   // sent / delivered / read
    b.append(tm); m.el = b;
    return b;
  };
  const render = () => {
    log.innerHTML = ''; typing.hidden = true;
    const t = threads.get(cur);
    if (!t || !t.msgs.length) log.append(el('p', 'empty-chat', t ? 'No messages yet. Say hi, send a voice note, or share a link or password as text.' : 'Chat opens when someone connects.'));
    else t.msgs.forEach((m) => log.append(bubble(m)));
    log.scrollTop = log.scrollHeight;
    ta.disabled = bSnip.disabled = bSend.disabled = !(t && t.online);
    bRec.disabled = !(t && t.online) && !rec;
  };
  function push(key, m) {
    const t = threads.get(key); if (!t) return;
    m.time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const live = m.kind === 'loc' && t.msgs.find((x) => x.kind === 'loc' && x.live && !!x.mine === !!m.mine);
    if (live) { Object.assign(live, m); if (key === cur) render(); return; }          // a live location updates its own bubble
    t.msgs.push(m);
    if (key !== cur) return;
    if (t.msgs.length === 1) render(); else { log.append(bubble(m)); log.scrollTop = log.scrollHeight; }   // append only, so playing audio isn't interrupted
  }
  const send = (kind) => {
    const text = ta.value.trim(); if (!text || !cur) return;
    const id = nextMsgId++;
    onSend(cur, kind, text, id); push(cur, { kind, text, mine: true, id, status: 'sent' }); ta.value = '';
  };
  bSend.onclick = () => send('msg');
  bSnip.onclick = () => send('snippet');
  ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send('msg'); } };
  ta.addEventListener('input', () => { const n = Date.now(); if (cur && n - lastTyping > 2500) { lastTyping = n; onTyping(cur); } });

  // Voice notes: tap to record (asks for the microphone), tap again to send
  async function startRec() {
    if (!cur) return;
    if (!window.MediaRecorder || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return toast('Voice notes aren’t supported in this browser.');
    let st;
    try { st = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (e) { toast(mediaError(e)); if (e && e.name === 'NotAllowedError') openPerms('Voice notes need microphone access.'); return; }
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((x) => MediaRecorder.isTypeSupported(x)) || '';
    const mr = new MediaRecorder(st, mime ? { mimeType: mime } : {}), chunks = [], t0 = Date.now();
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const timer = setInterval(() => { const s = Math.round((Date.now() - t0) / 1000); bRec.textContent = `Stop and send · ${s}s`; if (s >= 120) stopRec(true); }, 500);
    rec = { mr, timer, key: cur, send: true };
    mr.onstop = async () => {
      clearInterval(timer); stopStream(st); const r = rec; rec = null; bRec.textContent = 'Voice note'; bCancel.hidden = true; render();
      if (!r.send) return;
      const blob = new Blob(chunks, { type: mr.mimeType || mime || 'audio/webm' });
      if (blob.size < 300) return toast('That recording was too short.');
      if (blob.size > 5 * MB) return toast('That voice note is too long to send.');
      const id = nextMsgId++, dur = Math.max(1, Math.round((Date.now() - t0) / 1000));
      onVoice(r.key, { id, data: await blob.arrayBuffer(), mime: blob.type.split(';')[0], dur });
      push(r.key, { kind: 'voice', mine: true, id, status: 'sent', dur, url: URL.createObjectURL(blob) });
    };
    mr.start(); bCancel.hidden = false; bRec.textContent = 'Stop and send · 0s';
  }
  const stopRec = (send) => { if (rec) { rec.send = send; rec.mr.stop(); } };
  bRec.onclick = () => (rec ? stopRec(true) : startRec());
  bCancel.onclick = () => stopRec(false);
  render();
  return {
    push,
    show(key) { cur = key; render(); },
    add(key) { threads.set(key, { msgs: [], online: true }); if (!cur) cur = key; render(); },
    drop(key) { const t = threads.get(key); if (t) { t.online = false; if (rec && rec.key === key) stopRec(false); render(); } },
    setStatus(key, ids, s) {                              // delivery / read ticks, updated in place
      const t = threads.get(key); if (!t) return;
      t.msgs.forEach((m) => {
        if (m.mine && ids.includes(m.id) && RANK[s] > RANK[m.status]) {
          m.status = s; const tk = m.el && m.el.querySelector('.tick');
          if (tk) { tk.className = 'tick ' + s; tk.textContent = '✓✓'; }
        }
      });
    },
    typing(key) {
      if (key !== cur) return;
      typing.textContent = 'typing…'; typing.hidden = false;
      clearTimeout(typingTimer); typingTimer = setTimeout(() => (typing.hidden = true), 3000);
    },
  };
}
// Validate an incoming chat message before showing it (never trust the other side's data)
function cleanChat(m) {
  const id = Number.isSafeInteger(m.id) ? m.id : null;
  if (m.kind === 'loc') {
    const lat = +m.lat, lon = +m.lon, acc = Math.max(0, +m.acc || 0);
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { kind: 'loc', lat, lon, acc, live: !!m.live } : null;
  }
  if (m.kind === 'voice') {
    const d = m.data, mime = String(m.mime || '').split(';')[0];
    const ok = d && (d instanceof ArrayBuffer || ArrayBuffer.isView(d)) && d.byteLength > 0 && d.byteLength <= 5 * MB;
    return ok && ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav'].includes(mime)
      ? { kind: 'voice', id, mime, dur: Math.min(600, Math.max(1, Math.round(+m.dur) || 1)), data: d } : null;
  }
  return { kind: m.kind === 'snippet' ? 'snippet' : 'msg', text: String(m.text).slice(0, 20000), id };
}
const chat = Chat($('chat'),
  (key, kind, text, id) => {
    const p = peers.get(key); if (p && p.conn.open) p.conn.send({ t: 'chat', kind, text, id });
    audit('chat', p ? p.label : key, `${kind === 'snippet' ? 'text snippet' : 'message'} sent (${text.length} chars)`);
  },
  (key) => { const p = peers.get(key); if (p && p.conn.open) p.conn.send({ t: 'typing' }); },
  (key, v) => {
    const p = peers.get(key); if (p && p.conn.open) p.conn.send({ t: 'chat', kind: 'voice', id: v.id, mime: v.mime, dur: v.dur, data: v.data });
    audit('chat', p ? p.label : key, `voice note sent (${v.dur} s)`);
  });

// Read receipts + unread markers (tab dot, page title, dot beside the name)
const isViewing = (p) => activeTab === 'chat' && !document.hidden && targetId === p.conn.peer;
function sendAck(p, ids, s) { if (ids.length && p.conn.open) p.conn.send({ t: 'ack', ids: ids.slice(0, 200), s }); }
function markRead(p) { if (p && p.unreadIds.length) { sendAck(p, p.unreadIds, 'read'); p.unreadIds = []; } }
function noteUnread(p) {
  if (isViewing(p)) return;
  unread++; document.title = `(${unread}) ${curTitle}`;
  $('chatTab').querySelector('.new').hidden = false; p.unread = true; renderTargets();
}
const clearUnread = () => {
  unread = 0; document.title = curTitle; $('chatTab').querySelector('.new').hidden = true;
  const p = target(); if (p) { p.unread = false; markRead(p); renderTargets(); }
};

/* ---------- QR code ---------- */
function drawQR(text) {
  try { const q = qrcode(0, 'M'); q.addData(text); q.make(); $('qrImg').src = q.createDataURL(6, 2); $('qrBox').hidden = false; }
  catch { $('qrBox').hidden = true; }
}

/* =====================================================================
   YOUR CODE: random by default, or a reserved code (hidden path)
   ===================================================================== */
async function startPeer(wanted) {
  const token = ++startToken;
  teardownPeer();
  const code = wanted || genCode();
  const role = await roleOf(code);
  if (token !== startToken) return;
  const p = new Peer(PREFIX + code, PEER_OPTIONS);
  peer = p;
  p.on('open', () => {
    if (p !== peer) return;
    myCode = code; myRole = role;
    myRules = role === 'admin' ? loadRules() : { ...DEFAULT_RULES };
    codeShown = role !== 'admin';
    applyBrand(myRules); fillRulesForm(); showMyCode(); refreshStatus(); refreshWorkspace();
    if (pendingJoin) { const c = pendingJoin; pendingJoin = ''; connectToCode(c); }
  });
  p.on('connection', (c) => onConnection(c, 'in'));
  p.on('call', onMediaCall);
  p.on('error', (e) => {
    if (p !== peer) return;
    if (e.type === 'unavailable-id') {                                  // code collision, or reserved code already in use
      p.destroy(); if (role) toast('That reserved code is in use right now. Using a random code instead.');
      return startPeer('');
    }
    if (e.type === 'peer-unavailable') return connectFail('No one is online with that code. Check it and try again.');
    toast('Connection problem: ' + (e.type || e.message));
  });
  p.on('disconnected', () => { if (p === peer && !p.destroyed) p.reconnect(); });
}

function teardownPeer() {
  endCall(false); stopLive(true); stopScan();
  if (pending) { clearTimeout(pending.timer); pending = null; }
  const old = peer; peer = null; myCode = ''; myRole = null;
  for (const p of [...peers.values()]) removePeer(p.conn);
  if (old && !old.destroyed) old.destroy();
  showMyCode(); refreshStatus();
}

function showMyCode() {
  const admin = isAdmin();
  $('roomCode').textContent = !myCode ? '······' : codeShown ? myCode : '•'.repeat(myCode.length);
  $('revealBtn').hidden = !admin; $('revealBtn').textContent = codeShown ? 'Hide code' : 'Show code';
  $('adminBadge').hidden = !admin; $('adminTab').hidden = !admin;
  if (myCode && codeShown) drawQR(shareLink(myCode)); else $('qrBox').hidden = true;   // reserved admin code stays masked until revealed
  if (!admin && activeTab === 'admin') showTab('files');
}

// Hidden activation path: ?host=CODE or the "Switch code" dialog
async function claimCode(raw) {
  const code = extractCode(raw);
  if (!/^[A-Z0-9]{6,12}$/.test(code) || !(await roleOf(code))) return false;   // same answer for every wrong code
  if (code === myCode) return true;
  if (peers.size && !confirm('Claiming this code will disconnect your current connections. Continue?')) return true;
  await startPeer(code); return true;
}

/* =====================================================================
   CONNECTIONS (both directions use the same code path)
   ===================================================================== */
function onConnection(conn, dir) {
  const reg = () => {
    if (!peer || peers.has(conn.peer) || conn.peer === peer.id) { conn.close(); return; }   // duplicate or self
    addPeer(conn, dir);
  };
  if (conn.open) reg(); else conn.on('open', reg);
  conn.on('data', (m) => onData(conn, m));
  conn.on('close', () => removePeer(conn));
  conn.on('error', () => removePeer(conn));
}

function addPeer(conn, dir) {
  const no = ++peerCounter, code = conn.peer.startsWith(PREFIX) ? conn.peer.slice(PREFIX.length) : conn.peer;
  const p = { conn, no, code, dir, since: Date.now(), label: dir === 'out' ? 'Room ' + code : 'Peer ' + no,
    isAdminHost: false, rules: null, queue: [], pumping: false, net: null, unread: false, unreadIds: [] };
  peers.set(conn.peer, p);
  // We can verify an admin room because only the holder of that ID can answer it
  p.roleP = dir === 'out' ? roleOf(code).then((r) => { p.isAdminHost = r === 'admin'; renderPeers(); refreshNotice(); return r; }) : Promise.resolve(null);
  chat.add(conn.peer);
  if (!targetId || !peers.has(targetId)) { targetId = conn.peer; chat.show(targetId); }
  if (isAdmin() && dir === 'in') conn.send({ t: 'rules', rules: myRules });
  if (dir === 'out' && pending && conn.peer === PREFIX + pending.code) connectDone();
  audit('join', p.label, `connected (${dir === 'in' ? 'inbound' : 'outbound'}) · id ${code}`);
  toast(`${p.label} connected`);
  if (peers.size === 1) maybeAskPerms();
  renderPeers(); renderTargets(); refreshWorkspace(); refreshStatus();
}

function removePeer(conn) {
  const p = peers.get(conn.peer); if (!p || p.conn !== conn) return;
  peers.delete(conn.peer);
  chat.drop(conn.peer);
  for (const [k, x] of incoming) if (x.peerId === conn.peer && !x.finished) { x.finished = true; x.writer?.abort().catch(() => {}); x.row.fail('Disconnected'); incoming.delete(k); }
  for (const x of outgoing.values()) if (x.peerId === conn.peer && !['done', 'declined', 'failed'].includes(x.state)) { x.abort?.abort(); x.state = 'failed'; x.row.fail('Disconnected'); }
  document.querySelectorAll(`[data-peer="${CSS.escape(conn.peer)}"]`).forEach((n) => n.remove());
  if (call && call.remoteId === conn.peer) endCall(false, 'Call ended');
  if (liveCtx && liveCtx.key === conn.peer) stopLive(true);
  if (p.isAdminHost) { applyBrand(isAdmin() ? myRules : DEFAULT_RULES); }
  audit('leave', p.label, 'disconnected');
  if (targetId === conn.peer) { targetId = [...peers.keys()][0] || ''; chat.show(targetId || null); }
  updateRequests(); renderPeers(); renderTargets(); refreshWorkspace(); refreshStatus(); refreshNotice();
}

function renderPeers() {
  const ul = $('peerList'); ul.innerHTML = '';
  for (const p of peers.values()) {
    const li = el('li'), row = el('div', 'row'), info = el('div');
    info.append(el('div', 'fname', p.label), el('div', 'meta', `${p.dir === 'in' ? 'Connected to you' : 'You joined'}${p.isAdminHost ? ' · admin room' : ''}`));
    const dot = el('span', 'dot'), left = el('div', 'file'); left.append(dot, info);
    const b = el('button', 'btn decline', 'Disconnect'); b.type = 'button';
    b.onclick = () => { try { p.conn.close(); } catch { /* ignore */ } removePeer(p.conn); };
    row.append(left, b); li.append(row); ul.append(li);
  }
  checkEmpty(ul, 'No one yet. Share your code or QR, or join someone else’s.');
  renderMonitor();
}
const refreshNotice = () => { $('adminNotice').hidden = ![...peers.values()].some((p) => p.isAdminHost); };

function renderTargets() {
  const sel = $('toSelect'); sel.innerHTML = '';
  for (const p of peers.values()) { const o = el('option', '', p.label + (p.unread ? ' •' : '')); o.value = p.conn.peer; sel.append(o); }
  sel.value = targetId;
}
$('toSelect').onchange = (e) => { targetId = e.target.value; chat.show(targetId); const p = target(); if (p) { p.unread = false; if (activeTab === 'chat' && !document.hidden) markRead(p); } renderTargets(); refreshLocks(); };

/* ---------- Joining someone else's code ---------- */
function connectFail(msg) {
  if (pending) { clearTimeout(pending.timer); try { pending.conn.close(); } catch { /* ignore */ } pending = null; }
  $('connectError').textContent = msg; $('connectError').hidden = false;
  $('connectBtn').disabled = false; $('connectBtn').textContent = 'Connect';
}
function connectDone() {
  if (pending) { clearTimeout(pending.timer); pending = null; }
  $('connectBtn').disabled = false; $('connectBtn').textContent = 'Connect'; $('codeInput').value = ''; $('connectError').hidden = true;
}
function connectToCode(raw) {
  const code = extractCode(raw);
  $('connectError').hidden = true;
  if (!/^[A-Z0-9]{6,12}$/.test(code)) return connectFail('Enter a valid code, or paste a share link.');
  if (!peer || !myCode) { pendingJoin = code; return connectFail('Still starting up. It will connect as soon as it’s ready.'); }
  if (code === myCode) return connectFail('That’s your own code. Share it with someone else.');
  if (peers.has(PREFIX + code)) return connectFail('You’re already connected to that code.');
  if (pending) return;
  stopScan();
  $('connectBtn').disabled = true; $('connectBtn').textContent = 'Connecting…';
  const conn = peer.connect(PREFIX + code, { reliable: true });
  pending = { code, conn, timer: setTimeout(() => connectFail('No answer from that code. Check it and make sure the other device has the page open.'), 12000) };
  onConnection(conn, 'out');
}

/* =====================================================================
   MESSAGE ROUTER
   ===================================================================== */
function onData(conn, m) {
  const p = peers.get(conn.peer);
  if (!p || p.conn !== conn || !m || typeof m !== 'object') return;
  if (typeof m.t === 'string' && m.t.startsWith('call')) return onCallMsg(p, m);
  switch (m.t) {
    case 'chat': {
      const c = cleanChat(m); if (!c) return;
      if (c.kind === 'voice') { c.url = URL.createObjectURL(new Blob([c.data], { type: c.mime })); delete c.data; }
      chat.push(conn.peer, c);
      if (c.id != null) {                                      // delivery receipt now, read receipt once they look at it
        if (isViewing(p)) sendAck(p, [c.id], 'read'); else { sendAck(p, [c.id], 'delivered'); if (p.unreadIds.length < 500) p.unreadIds.push(c.id); }
      }
      noteUnread(p);
      notify(p.label, c.kind === 'loc' ? 'Shared a location' : c.kind === 'voice' ? 'Sent a voice note' : c.text.slice(0, 80), 'chat' + conn.peer);
      if (c.kind !== 'loc' || !c.live || Date.now() - (p.locLog || 0) > 60000) {   // log live updates once a minute
        p.locLog = Date.now();
        audit(c.kind === 'loc' ? 'location' : 'chat', p.label, c.kind === 'loc' ? (c.live ? 'live location update' : 'location shared')
          : c.kind === 'voice' ? `voice note received (${c.dur} s)` : `${c.kind === 'snippet' ? 'text snippet' : 'message'} received (${c.text.length} chars)`);
      }
      break;
    }
    case 'ack': if (Array.isArray(m.ids) && (m.s === 'delivered' || m.s === 'read')) chat.setStatus(conn.peer, m.ids.filter(Number.isSafeInteger).slice(0, 200), m.s); break;
    case 'typing': chat.typing(conn.peer); break;
    case 'offer': onOffer(p, m); break;
    case 'chunk': onChunk(p, m); break;
    case 'done': onDone(p, m); break;
    case 'cancel': onCancel(p, m); break;
    case 'accept': { const x = outgoing.get(m.id); if (x && x.peerId === conn.peer) { x.state = 'queued'; x.row.note('Accepted, starting…'); p.queue.push(x); pump(p); } break; }
    case 'decline': { const x = outgoing.get(m.id); if (x && x.peerId === conn.peer) { x.state = 'declined'; x.abort?.abort(); x.row.fail(String(m.reason || 'Declined by receiver').slice(0, 100)); audit('declined', p.label, `${x.name} was declined`); } break; }
    case 'rules': p.roleP.then(() => {                 // only a verified admin room may push rules
      if (!p.isAdminHost || peers.get(conn.peer) !== p) return;
      p.rules = cleanRules(m.rules || {}); applyBrand(p.rules); refreshLocks();
    }); break;
    case 'kick': p.roleP.then(() => {
      if (!p.isAdminHost || peers.get(conn.peer) !== p) return;
      toast('The room admin disconnected you.'); try { conn.close(); } catch { /* ignore */ } removePeer(conn);
    }); break;
  }
}

/* =====================================================================
   RULES (admin pushes them; peers of that admin room obey them)
   ===================================================================== */
const cleanRules = (r) => ({
  title: String(r.title || TITLE0).slice(0, 40), banner: String(r.banner || '').slice(0, 200),
  files: r.files !== false, link: r.link !== false, calls: r.calls !== false, maxFileMB: Math.max(0, Math.min(1e6, +r.maxFileMB || 0)),
});
function loadRules() { try { return cleanRules(JSON.parse(localStorage.getItem('droplink-rules') || '{}')); } catch { return { ...DEFAULT_RULES }; } }
function saveRules() { try { localStorage.setItem('droplink-rules', JSON.stringify(myRules)); } catch { /* storage blocked */ } }
function applyBrand(r) {
  curTitle = r.title || TITLE0; $('siteTitle').textContent = curTitle;
  document.title = unread ? `(${unread}) ${curTitle}` : curTitle;
  const b = $('banner'); b.textContent = r.banner || ''; b.hidden = !r.banner;
}
const canUse = (p, f) => !(p && p.isAdminHost && p.rules && p.rules[f] === false);
function sizeBlock(p, size) {
  const max = p && p.isAdminHost && p.rules ? p.rules.maxFileMB : 0;
  return max > 0 && size > max * MB ? `This room only allows files up to ${max} MB.` : '';
}
// What the admin enforces on files/calls coming in from guests
function inboundBlock(p, m) {
  if (!isAdmin() || p.dir !== 'in') return '';
  if (!myRules.files) return 'File transfers are turned off in this room.';
  if (m.via === 'link' && !myRules.link) return 'Link relay is turned off in this room.';
  if (myRules.maxFileMB > 0 && m.size > myRules.maxFileMB * MB) return `Files over ${myRules.maxFileMB} MB aren’t allowed in this room.`;
  return '';
}
function refreshLocks() {
  const p = target();
  [['files', 'lockFiles'], ['link', 'lockLink'], ['calls', 'lockCall']].forEach(([f, id]) => {
    const off = !canUse(p, f); $(id).hidden = !off; $(id).parentElement.classList.toggle('locked', off);
  });
}

/* ---------- Admin panel ---------- */
function fillRulesForm() {
  $('ruleTitle').value = myRules.title; $('ruleBanner').value = myRules.banner; $('ruleMax').value = myRules.maxFileMB || 0;
  $('ruleFiles').checked = myRules.files; $('ruleLink').checked = myRules.link; $('ruleCalls').checked = myRules.calls;
}
let rulesTimer = null;
function onRulesInput() {
  if (!isAdmin()) return;
  clearTimeout(rulesTimer);
  rulesTimer = setTimeout(() => {
    myRules = cleanRules({ title: $('ruleTitle').value.trim(), banner: $('ruleBanner').value.trim(), files: $('ruleFiles').checked,
      link: $('ruleLink').checked, calls: $('ruleCalls').checked, maxFileMB: $('ruleMax').value });
    saveRules(); applyBrand(myRules);
    for (const p of peers.values()) if (p.dir === 'in' && p.conn.open) p.conn.send({ t: 'rules', rules: myRules });   // live push
    audit('rules', 'Admin', 'rules updated and pushed to connected peers');
  }, 250);
}
['ruleTitle', 'ruleBanner', 'ruleFiles', 'ruleLink', 'ruleCalls', 'ruleMax'].forEach((id) => $(id).addEventListener('input', onRulesInput));

function kickPeer(p) {
  if (!isAdmin()) return;
  audit('kick', p.label, 'disconnected by admin');
  try { p.conn.send({ t: 'kick' }); } catch { /* ignore */ }
  setTimeout(() => { try { p.conn.close(); } catch { /* ignore */ } removePeer(p.conn); }, 150);
}
$('kickAll').onclick = () => [...peers.values()].forEach(kickPeer);
$('auditClear').onclick = () => { auditLog.length = 0; renderAudit(); };
$('auditExport').onclick = () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(auditLog, null, 2)], { type: 'application/json' }));
  const a = el('a'); a.href = url; a.download = 'droplink-activity.json'; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};

// Connection details from WebRTC getStats(): type (direct/relayed), protocol, remote address, round-trip time
async function connNet(conn) {
  try {
    const rep = await conn.peerConnection.getStats(), cands = new Map(); let pair = null;
    rep.forEach((r) => { if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands.set(r.id, r); });
    rep.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = rep.get(r.selectedCandidatePairId); });
    if (!pair) rep.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
    if (!pair) return null;
    const l = cands.get(pair.localCandidateId) || {}, r = cands.get(pair.remoteCandidateId) || {};
    const type = l.candidateType === 'relay' || r.candidateType === 'relay' ? 'Relayed (TURN)' : l.candidateType === 'host' && r.candidateType === 'host' ? 'Direct (same network)' : 'Direct (via STUN)';
    return { type, proto: (r.protocol || l.protocol || '?').toUpperCase(), remote: `${r.address || r.ip || 'hidden'}${r.port ? ':' + r.port : ''}`,
      rtt: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null };
  } catch { return null; }
}
function renderMonitor() {
  const ul = $('monitor'); ul.innerHTML = '';
  if (!isAdmin()) return;
  for (const p of peers.values()) {
    const li = el('li'), row = el('div', 'row'), info = el('div');
    const n = p.net;
    info.append(el('div', 'fname', p.label), el('div', 'meta', `ID ${p.code} · since ${fmtTime(p.since)} · ${p.dir === 'in' ? 'inbound' : 'outbound'}`),
      el('div', 'meta', n ? `${n.type} · ${n.proto} · ${n.remote}${n.rtt != null ? ' · ' + n.rtt + ' ms' : ''}` : 'measuring connection…'));
    const k = el('button', 'btn decline', 'Kick'); k.type = 'button'; k.onclick = () => kickPeer(p);
    row.append(info, k); li.append(row); ul.append(li);
  }
  checkEmpty(ul, 'No one connected right now.');
}
setInterval(async () => {
  if (!isAdmin() || activeTab !== 'admin' || document.hidden) return;
  for (const p of peers.values()) p.net = await connNet(p.conn);
  renderMonitor();
}, 3000);

/* =====================================================================
   FILES: both directions, any size
   ===================================================================== */
function offerFiles(files, via = 'file', extra = null) {
  const p = target();
  if (!p || !p.conn.open) return toast('Connect to someone first.');
  if (!canUse(p, 'files')) return toast('The room admin has turned file transfers off.');
  let n = 0;
  for (const f of files) {
    const why = sizeBlock(p, f.size); if (why) { toast(why); continue; }
    const id = nextId++, name = f.webkitRelativePath || f.name;
    outgoing.set(id, { id, peerId: p.conn.peer, name, file: f, state: 'offered', row: makeRow($('transfers'), name, f.size, `To ${p.label} · waiting for approval`) });
    p.conn.send({ t: 'offer', id, name, size: f.size, mime: f.type, via });
    audit('send', p.label, `offered ${name} (${fmtSize(f.size)})`); n++;
  }
  if (n) toast(`${n} file${n > 1 ? 's' : ''} sent for approval`);
}

// Incoming request
function onOffer(p, m) {
  if (typeof m.name !== 'string' || !Number.isFinite(m.size)) return;
  const why = inboundBlock(p, m);
  if (why) { p.conn.send({ t: 'decline', id: m.id, reason: why }); return audit('blocked', p.label, `${m.name} (${sz(m.size)}) blocked: ${why}`); }
  audit('request', p.label, `wants to send ${m.name} (${sz(m.size)})${m.via === 'link' ? ' · link relay' : ''}`);
  const key = p.conn.peer + ':' + m.id, conn = p.conn;
  const li = el('li'); li.dataset.peer = conn.peer; li.dataset.key = key;
  const row = el('div', 'row'), file = el('div', 'file'), info = el('div'), actions = el('div', 'actions');
  info.append(el('div', 'fname', m.name), el('div', 'meta', `${sz(m.size)} from ${p.label}${m.via === 'link' ? ' · relayed download' : ''}`));
  file.append(el('span', 'ext ' + kindOf(m.name), m.name.includes('.') ? m.name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE'), info);
  const yes = el('button', 'btn accept', 'Accept'), no = el('button', 'btn decline', 'Decline');
  yes.type = no.type = 'button';
  actions.append(yes, no); row.append(file, actions); li.appendChild(row);
  addItem($('requestList'), li); updateRequests();
  toast(`${p.label} wants to send ${m.name}`); notify(p.label, `wants to send ${m.name}`, 'file' + key);

  yes.onclick = async (e) => {
    let writer = null;
    // Very large files: stream straight to a file where allowed (Chrome/Edge); otherwise 8 MB Blobs
    if (e.isTrusted && window.showSaveFilePicker && m.size > BIG) {
      try { writer = await (await showSaveFilePicker({ suggestedName: m.name.split('/').pop() })).createWritable(); }
      catch { writer = null; }
    }
    if (!peers.has(conn.peer)) return;
    li.remove(); updateRequests();
    const r = makeRow($('transfers'), m.name, m.size, `From ${p.label}`);
    r.begin(); r.update(0);
    incoming.set(key, { peerId: conn.peer, label: p.label, name: m.name, size: m.size, mime: m.mime, chunks: [], parts: [], pending: 0, writer, queue: Promise.resolve(), received: 0, finished: false, row: r });
    completedFlag = false; refreshStatus(); audit('accept', p.label, `accepted ${m.name}`);
    conn.send({ t: 'accept', id: m.id });
  };
  no.onclick = () => { li.remove(); updateRequests(); conn.send({ t: 'decline', id: m.id }); audit('decline', p.label, `declined ${m.name}`); };
}
function updateRequests() {
  const n = $('requestList').querySelectorAll('li[data-key]').length;
  $('reqBox').hidden = n === 0; $('acceptAll').hidden = n < 2;
}
$('acceptAll').onclick = () => $('requestList').querySelectorAll('.btn.accept').forEach((b) => b.click());

function onChunk(p, m) {
  const x = incoming.get(p.conn.peer + ':' + m.id);
  if (!x || x.finished || !m.data) return;
  if (x.writer) x.queue = x.queue.then(() => x.writer.write(m.data));
  else {
    x.chunks.push(m.data); x.pending += m.data.byteLength;
    if (x.pending >= PART) { x.parts.push(new Blob(x.chunks)); x.chunks = []; x.pending = 0; }
  }
  x.received += m.data.byteLength; x.row.update(x.received);
}
function onDone(p, m) {
  const key = p.conn.peer + ':' + m.id, x = incoming.get(key);
  if (!x || x.finished) return;
  x.finished = true; incoming.delete(key); refreshStatus();
  const total = typeof m.size === 'number' ? m.size : x.size;
  if (total >= 0 && x.received !== total) { x.writer?.abort().catch(() => {}); audit('failed', x.label, `${x.name} incomplete`); return x.row.fail('Incomplete transfer'); }
  const ok = (msg) => { x.row.finish(msg); completedFlag = true; refreshStatus(); audit('received', x.label, `${x.name} (${fmtSize(x.received)}) saved`); };
  if (x.writer) {
    x.queue.then(() => x.writer.close()).then(() => ok('Saved to the location you chose')).catch(() => x.row.fail('Could not write the file'));
    return;
  }
  const blob = new Blob([...x.parts, ...x.chunks], { type: x.mime || '' });
  const url = URL.createObjectURL(blob), a = el('a');
  a.href = url; a.download = x.name; document.body.appendChild(a); a.click(); a.remove();
  if ((x.mime || '').startsWith('image/')) x.row.preview(url); else setTimeout(() => URL.revokeObjectURL(url), 60000);
  x.chunks = []; x.parts = [];
  ok('Saved to your downloads');
}
function onCancel(p, m) {
  const key = p.conn.peer + ':' + m.id;
  document.querySelector(`[data-key="${CSS.escape(key)}"]`)?.remove(); updateRequests();
  const x = incoming.get(key);
  if (x && !x.finished) { x.finished = true; x.writer?.abort().catch(() => {}); x.row.fail('Cancelled by sender'); incoming.delete(key); refreshStatus(); }
}

/* Sending: one file at a time per peer, with back-pressure on the data channel */
async function pump(p) {
  if (p.pumping) return; p.pumping = true;
  while (p.queue.length && peers.get(p.conn.peer) === p) await sendFile(p, p.queue.shift());
  p.pumping = false;
}
async function sendFile(p, x) {
  const conn = p.conn, id = x.id;
  x.state = 'sending'; completedFlag = false; refreshStatus(); x.row.begin();
  const out = async (buf, sent) => {
    while (conn.dataChannel && conn.dataChannel.bufferedAmount > MAX_BUFFER) await sleep(25);   // back-pressure
    if (peers.get(conn.peer) !== p) throw new Error('closed');
    conn.send({ t: 'chunk', id, data: buf }); x.row.update(sent);
  };
  try {
    let sent = 0;
    if (x.file) {
      for (let off = 0; off < x.file.size; off += CHUNK) {
        const buf = await x.file.slice(off, off + CHUNK).arrayBuffer();
        sent = Math.min(off + CHUNK, x.file.size); await out(buf, sent);
      }
    } else {                                          // link relay: pipe the download live, never stored
      const reader = x.resp.body.getReader();
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        for (let o = 0; o < value.length; o += CHUNK) { const part = value.slice(o, o + CHUNK); sent += part.length; await out(part.buffer, sent); }
      }
    }
    conn.send({ t: 'done', id, size: sent });
    x.state = 'done'; x.row.finish('Sent'); completedFlag = true; audit('sent', p.label, `${x.name} (${fmtSize(sent)}) delivered`);
  } catch {
    x.abort?.abort(); x.state = 'failed'; x.row.fail('Transfer failed');
    try { if (conn.open) conn.send({ t: 'cancel', id }); } catch { /* connection gone */ }
    audit('failed', p.label, `${x.name} failed while sending`);
  }
  refreshStatus();
}

/* =====================================================================
   LINK RELAY: this device downloads the URL and pipes it on live.
   Only name, size, type and binary chunks are sent. The URL never is.
   ===================================================================== */
async function sendLink() {
  const err = $('urlError'); err.hidden = true;
  const btn = $('urlBtn'), idle = 'Fetch and send';
  const fail = (msg) => { err.textContent = msg; err.hidden = false; btn.disabled = false; btn.textContent = idle; };
  const p = target();
  let u; try { u = new URL($('urlInput').value.trim()); } catch { return fail('Paste a full link that starts with https://'); }
  if (!p || !p.conn.open) return fail('Connect to someone first.');
  if (!canUse(p, 'link')) return fail('The room admin has turned link relay off.');
  if (u.protocol === 'http:' && location.protocol === 'https:') return fail('Browsers block http links on this https site. Use the https version of the link.');
  const proxy = $('proxyInput').value.trim();
  btn.disabled = true; btn.textContent = 'Checking link…';
  const abort = new AbortController();
  try {
    // no-store + no credentials/referrer: nothing is cached or leaked
    const resp = await fetch(proxy ? proxy + encodeURIComponent(u.href) : u.href, { signal: abort.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const type = resp.headers.get('content-type') || '';
    if (type.includes('text/html')) { abort.abort(); throw new Error('HTML'); }
    const len = parseInt(resp.headers.get('content-length'), 10);
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    let name = $('urlName').value.trim();
    if (!name) { try { name = decodeURIComponent(last); } catch { name = last; } }
    name = name || 'download';
    const size = Number.isFinite(len) ? len : -1;
    const why = size >= 0 ? sizeBlock(p, size) : '';
    if (why) { abort.abort(); throw new Error('BLOCK:' + why); }
    const id = nextId++;
    outgoing.set(id, { id, peerId: p.conn.peer, name, resp, abort, state: 'offered', row: makeRow($('transfers'), name, size, `To ${p.label} · waiting for approval`) });
    p.conn.send({ t: 'offer', id, name, size, mime: type, via: 'link' });   // note: no URL
    audit('link', p.label, `offered link-relayed file ${name} (${sz(size)})`);
    $('urlInput').value = ''; $('urlName').value = '';
    toast('Waiting for them to accept. Keep this tab open.');
    btn.disabled = false; btn.textContent = idle;
  } catch (e) {
    fail(e.message === 'HTML' ? 'That link opens a web page, not a file. Use the direct download link.'
      : e.message.startsWith('BLOCK:') ? e.message.slice(6)
      : e.message.startsWith('HTTP') ? `The server answered ${e.message}. Check that the link still works.`
      : 'The browser couldn’t read that link. Many sites block downloads from other websites (CORS). Try another link, or set a CORS proxy under the option above.');
  }
}

/* =====================================================================
   CALLS (voice / video / screen share)
   Signalling rides the data connection; the answerer opens the media call.
   ===================================================================== */
let call = null;      // {remoteId,name,video,state:'out'|'in'|'live',local,mc,timer,t0,facing,screen}
const mediaError = (e) => ({
  NotAllowedError: 'Permission was blocked. Tap the lock icon in the address bar and allow the microphone and camera.',
  NotFoundError: 'No microphone or camera was found on this device.',
  NotReadableError: 'The microphone or camera is being used by another app.',
}[e && e.name] || 'Couldn’t start the microphone or camera.');
const getMedia = (video, facing = 'user') => navigator.mediaDevices.getUserMedia({
  audio: { echoCancellation: true, noiseSuppression: true },
  video: video ? { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
});
const callConn = () => (call && peers.get(call.remoteId) ? peers.get(call.remoteId).conn : null);
function callSignal(msg) { const c = callConn(); if (c && c.open) c.send(msg); }

async function startCall(video) {
  const p = target();
  if (!p || !p.conn.open) return toast('Connect to someone first.');
  if (!canUse(p, 'calls')) return toast('The room admin has turned calls off.');
  if (call) return toast('You’re already in a call.');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return toast('Calls need a secure (https) page and a modern browser.');
  let local;
  try { local = await getMedia(video); }
  catch (e) { toast(mediaError(e)); if (e && e.name === 'NotAllowedError') openPerms('Calls need microphone and camera access.'); return; }
  if (call || !peers.has(p.conn.peer)) return stopStream(local);
  call = { remoteId: p.conn.peer, name: p.label, video, state: 'out', local, facing: 'user' };
  openStage(); callSignal({ t: 'call', video }); refreshStatus(); startRing('out');
  audit('call', p.label, `${video ? 'video' : 'voice'} call started (outgoing)`);
}
function onCallMsg(p, m) {
  if (m.t === 'call') {
    if (isAdmin() && p.dir === 'in' && !myRules.calls) { p.conn.send({ t: 'call-decline', reason: 'Calls are turned off in this room.' }); return audit('blocked', p.label, 'call blocked by rules'); }
    if (call) return p.conn.send({ t: 'call-busy' });
    call = { remoteId: p.conn.peer, name: p.label, video: !!m.video, state: 'in', facing: 'user' };
    $('ringTitle').textContent = `${p.label} is calling`; $('ringSub').textContent = m.video ? 'Video call' : 'Voice call'; $('ring').hidden = false;
    startRing('in'); notify(`${p.label} is calling`, m.video ? 'Video call' : 'Voice call', 'call');
    return audit('call', p.label, `${m.video ? 'video' : 'voice'} call ringing (incoming)`);
  }
  if (!call || call.remoteId !== p.conn.peer) return;
  if (m.t === 'call-end') endCall(false, call.state === 'in' ? 'Missed call from ' + p.label : 'Call ended');
  else if (m.t === 'call-decline') endCall(false, String(m.reason || p.label + ' declined the call.').slice(0, 100));
  else if (m.t === 'call-busy') endCall(false, p.label + ' is on another call.');
  else if (m.t === 'call-cam') { call.remote = { facing: m.facing === 'environment' ? 'environment' : 'user', screen: !!m.screen }; applyMirror(); }
}
async function answerCall() {
  const c = call; if (!c || c.state !== 'in') return;
  $('ring').hidden = true; stopRing();
  try { c.local = await getMedia(c.video); }
  catch (e) { toast(mediaError(e)); if (e && e.name === 'NotAllowedError') openPerms('Calls need microphone and camera access.'); endCall(true); return; }
  if (call !== c) return stopStream(c.local);
  c.state = 'live'; openStage();
  bindMedia(c, peer.call(c.remoteId, c.local));
  audit('call', c.name, 'call answered');
}
function onMediaCall(mc) {
  if (!call || call.state !== 'out' || mc.peer !== call.remoteId) return mc.close();
  mc.answer(call.local); bindMedia(call, mc);
}
function bindMedia(c, mc) {
  c.mc = mc;
  mc.on('stream', (rs) => {
    if (call !== c) return;
    stopRing();
    const v = $('remoteVideo'); v.srcObject = rs; v.play().catch(() => {});
    c.state = 'live'; sendCam();
    if (!c.t0) { c.t0 = Date.now(); c.timer = setInterval(tick, 1000); }
    tick();
  });
  mc.on('close', () => call === c && endCall(false, 'Call ended'));
  mc.on('error', () => call === c && endCall(true, 'Call failed'));
}
function tick() {
  if (!call || !call.t0) return;
  const s = Math.floor((Date.now() - call.t0) / 1000);
  $('stageState').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
function endCall(notifyPeer, msg) {
  const c = call; if (!c) return;
  if (notifyPeer) callSignal({ t: c.state === 'in' ? 'call-decline' : 'call-end' });
  call = null; clearInterval(c.timer); stopRing();
  try { c.mc && c.mc.close(); } catch { /* already closed */ }
  stopStream(c.local);
  $('remoteVideo').srcObject = null; $('localVideo').srcObject = null;
  $('stage').hidden = true; $('stageBackdrop').hidden = true; $('ring').hidden = true;
  $('localVideo').classList.remove('mirror'); $('remoteVideo').classList.remove('mirror');
  if (msg) toast(msg);
  // WhatsApp-style call history line in the chat
  const kind = c.video ? 'video' : 'voice', secs = c.t0 ? Math.round((Date.now() - c.t0) / 1000) : 0;
  const log = c.t0 ? `${kind[0].toUpperCase() + kind.slice(1)} call · ${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
    : c.state === 'in' ? (notifyPeer ? `Declined ${kind} call` : `Missed ${kind} call`)
    : /declined|turned off|another call/.test(msg || '') ? `${kind[0].toUpperCase() + kind.slice(1)} call declined` : `${kind[0].toUpperCase() + kind.slice(1)} call, no answer`;
  chat.push(c.remoteId, { kind: 'sys', text: log });
  if (c.state === 'in' && !notifyPeer && !c.t0) notify('Missed ' + kind + ' call', c.name, 'call');
  audit('call', c.name, `call ended${c.t0 ? ' after ' + secs + ' s' : ''}`);
  refreshStatus();
}
// Mirror the front camera (like a selfie preview). Rear camera and screen shares are never mirrored.
function applyMirror() {
  if (!call) return;
  const front = call.facing === 'user' && !call.screen, r = call.remote || { facing: 'user', screen: false };
  $('localVideo').classList.toggle('mirror', front);
  $('remoteVideo').classList.toggle('mirror', MIRROR_REMOTE && call.video && r.facing === 'user' && !r.screen);
}
const sendCam = () => call && callSignal({ t: 'call-cam', facing: call.facing, screen: !!call.screen });   // tells the other side what we are sending

function openStage() {
  const c = call, st = $('stage');
  st.hidden = false; st.classList.toggle('voice', !c.video);
  $('stageName').textContent = c.name;
  $('avatar').textContent = c.name.split(' ').map((w) => w[0]).join('').slice(0, 3);
  $('stageState').textContent = c.state === 'out' ? 'Calling…' : 'Connecting…';
  $('localVideo').srcObject = c.local;
  $('camBtn').hidden = $('flipBtn').hidden = !c.video;
  $('screenBtn').hidden = !c.video || !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  setCtl(); applyMirror();
  $('stageBackdrop').hidden = false;
}
function setCtl() {
  const a = call && call.local ? call.local.getAudioTracks()[0] : null, v = call && call.local ? call.local.getVideoTracks()[0] : null;
  const paint = (id, off, onTxt, offTxt) => { $(id).textContent = off ? offTxt : onTxt; $(id).classList.toggle('off', off); };
  paint('micBtn', !!a && !a.enabled, 'Mute', 'Unmute');
  paint('camBtn', !!v && !v.enabled, 'Camera off', 'Camera on');
  paint('screenBtn', !!(call && call.screen), 'Share screen', 'Stop sharing');
}
function swapVideo(track) {                            // camera flip / screen share without restarting the call
  const c = call; if (!c) return;
  const old = c.local.getVideoTracks()[0];
  if (old) { c.local.removeTrack(old); old.stop(); }
  c.local.addTrack(track);
  const snd = c.mc && c.mc.peerConnection && c.mc.peerConnection.getSenders().find((x) => x.track && x.track.kind === 'video');
  if (snd) snd.replaceTrack(track);
  $('localVideo').srcObject = c.local; setCtl(); applyMirror(); sendCam();
}
async function useCamera() {
  const st = await getMedia(true, call.facing); st.getAudioTracks().forEach((t) => t.stop());
  call.screen = false; swapVideo(st.getVideoTracks()[0]);
}
$('micBtn').onclick = () => { call?.local.getAudioTracks().forEach((t) => (t.enabled = !t.enabled)); setCtl(); };
$('camBtn').onclick = () => { call?.local.getVideoTracks().forEach((t) => (t.enabled = !t.enabled)); setCtl(); };
$('flipBtn').onclick = async () => {
  if (!call || call.screen) return;
  call.facing = call.facing === 'user' ? 'environment' : 'user';
  try { await useCamera(); } catch (e) { toast(mediaError(e)); }
};
$('screenBtn').onclick = async () => {
  if (!call) return;
  try {
    if (call.screen) return await useCamera();
    const ds = await navigator.mediaDevices.getDisplayMedia({ video: true }), t = ds.getVideoTracks()[0];
    call.screen = true; swapVideo(t);
    t.onended = () => { if (call && call.screen) useCamera().catch(() => {}); };   // the browser's own "Stop sharing"
  } catch (e) { if (e.name !== 'NotAllowedError') toast('Couldn’t share the screen.'); }
};
$('endBtn').onclick = () => endCall(true);
$('ringYes').onclick = answerCall;
$('ringNo').onclick = () => endCall(true);

/* ---------- Location: one-time pin or live updates for 15 minutes ---------- */
let liveCtx = null, lastLive = 0;
const liveButtons = [];
function setLiveLabel() { liveButtons.forEach((b) => (b.textContent = liveCtx ? 'Stop live location' : 'Share live location')); }
function stopLive(quiet) {
  if (!liveCtx) return;
  const c = liveCtx; liveCtx = null;
  navigator.geolocation.clearWatch(c.watch); clearTimeout(c.timer);
  if (!quiet && c.last) {                              // tell the other side the live sharing ended
    const m = { ...c.last, live: false };
    c.send(m); chat.push(c.key, { kind: 'loc', lat: m.lat, lon: m.lon, acc: m.acc, live: false, mine: true });
    audit('location', peers.get(c.key)?.label || c.key, 'live location sharing stopped');
  }
  setLiveLabel();
}
function shareLocation(live) {
  const p = target(); if (!p || !p.conn.open) return toast('Connect to someone first.');
  if (!navigator.geolocation) return toast('Location isn’t available in this browser.');
  const key = p.conn.peer, send = (m) => { const q = peers.get(key); if (q && q.conn.open) q.conn.send(m); };
  const fail = (e) => toast(e.code === 1 ? 'Location permission was blocked. Tap the lock icon in the address bar and allow location.' : 'Couldn’t get your location. Check that location is turned on.');
  const emit = (pos) => {
    const c = pos.coords, m = { t: 'chat', kind: 'loc', lat: c.latitude, lon: c.longitude, acc: c.accuracy, live };
    send(m); chat.push(key, { kind: 'loc', lat: m.lat, lon: m.lon, acc: m.acc, live, mine: true }); return m;
  };
  if (!live) return navigator.geolocation.getCurrentPosition((pos) => { emit(pos); audit('location', p.label, 'location shared'); }, fail, { enableHighAccuracy: true, timeout: 15000 });
  stopLive(); lastLive = 0;
  const ctx = (liveCtx = { key, send, last: null, timer: setTimeout(() => stopLive(), 15 * 60 * 1000) });
  ctx.watch = navigator.geolocation.watchPosition((pos) => {
    if (Date.now() - lastLive < 5000) return;          // at most one update every 5 seconds
    if (!lastLive) audit('location', p.label, 'live location sharing started (15 min)');
    lastLive = Date.now(); ctx.last = emit(pos);
  }, (e) => { stopLive(true); fail(e); }, { enableHighAccuracy: true });
  setLiveLabel();
}

/* ---------- Permissions: live badges and a guided "Grant" screen ---------- */
const PERMS = [
  { key: 'microphone', title: 'Microphone', why: 'Voice and video calls, voice notes' },
  { key: 'camera', title: 'Camera', why: 'Video calls and taking photos' },
  { key: 'geolocation', title: 'Location', why: 'Share your location or live location' },
  { key: 'notifications', title: 'Notifications', why: 'Ring and alert you when this tab is in the background' },
];
async function permState(name) {                         // 'granted' | 'denied' | 'prompt' | 'unsupported'
  try {
    if (name === 'notifications') return 'Notification' in window ? { granted: 'granted', denied: 'denied', default: 'prompt' }[Notification.permission] : 'unsupported';
    return (await navigator.permissions.query({ name })).state;
  } catch { return 'prompt'; }
}
async function requestPerm(key) {
  try {
    if (key === 'microphone') stopStream(await navigator.mediaDevices.getUserMedia({ audio: true }));
    else if (key === 'camera') stopStream(await navigator.mediaDevices.getUserMedia({ video: true }));
    else if (key === 'geolocation') await new Promise((res, rej) => navigator.geolocation.getCurrentPosition(res, rej, { timeout: 15000 }));
    else if (key === 'notifications') await Notification.requestPermission();
  } catch { /* denied or unavailable: the status shows it */ }
}
const STATE_LABEL = { granted: 'Allowed', denied: 'Blocked', prompt: 'Ask', unsupported: 'Not supported' };
async function renderPerms() {
  const box = $('permList'); box.innerHTML = '';
  for (const it of PERMS) {
    const st = await permState(it.key), li = el('li'), row = el('div', 'row'), info = el('div'), act = el('div', 'actions');
    info.append(el('div', 'fname', it.title), el('div', 'meta', it.why));
    const chip = el('span', 'chip', STATE_LABEL[st]); chip.dataset.s = st;
    act.append(chip);
    if (st === 'prompt') { const b = el('button', 'btn primary', 'Grant'); b.type = 'button'; b.onclick = async () => { b.disabled = true; await requestPerm(it.key); renderPerms(); refreshPerms(); }; act.append(b); }
    row.append(info, act); li.append(row);
    if (st === 'denied') li.append(el('p', 'help', 'Blocked in your browser. Tap the lock icon next to the address, open Site settings, switch this to Allow, then reload the page.'));
    box.append(li);
  }
}
function openPerms(reason) {
  $('permReason').textContent = reason || ''; $('permReason').hidden = !reason;
  $('permModal').hidden = false; renderPerms();
}
function closePerms() { $('permModal').hidden = true; refreshPerms(); }
async function grantAll() {                              // notifications first: it needs the tap; then one prompt for mic + camera; then location
  const btn = $('permAll'); btn.disabled = true;
  await requestPerm('notifications');
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    try { stopStream(await navigator.mediaDevices.getUserMedia({ audio: true, video: true })); }
    catch { await requestPerm('microphone'); await requestPerm('camera'); }
  }
  await requestPerm('geolocation');
  btn.disabled = false; await renderPerms(); refreshPerms();
}
async function maybeAskPerms() {                         // asked once, the first time someone connects
  try { if (localStorage.getItem('droplink-perm-asked')) return; } catch { /* storage blocked */ }
  const states = await Promise.all(PERMS.map((i) => permState(i.key)));
  if (states.includes('prompt')) setTimeout(() => openPerms('Allow these so calls, voice notes, location and alerts work smoothly.'), 600);
  try { localStorage.setItem('droplink-perm-asked', '1'); } catch { /* storage blocked */ }
}
const permChips = [];
async function refreshPerms() {
  for (const { key, title, chip } of permChips) {
    const st = await permState(key); chip.dataset.s = st; chip.textContent = `${title}: ${STATE_LABEL[st]}`;
    try { if (key !== 'notifications') { const q = await navigator.permissions.query({ name: key }); q.onchange = refreshPerms; } } catch { /* not supported */ }
  }
}
$('permAll').onclick = grantAll;
$('permClose').onclick = closePerms;

(function buildCallPane() {
  const root = $('callPane'), perms = el('div', 'perms');
  PERMS.forEach((it) => { const chip = el('span', 'chip', it.title); perms.append(chip); permChips.push({ ...it, chip }); });
  const btn = (txt, cls, fn) => { const b = el('button', 'btn ' + cls, txt); b.type = 'button'; b.onclick = fn; return b; };
  const live = btn('Share live location', '', () => (liveCtx ? stopLive() : shareLocation(true)));
  liveButtons.push(live);
  const r0 = el('div', 'btns'), r1 = el('div', 'btns'), r2 = el('div', 'btns');
  r0.append(btn('Grant permissions', '', () => openPerms()));
  r1.append(btn('Voice call', '', () => startCall(false)), btn('Video call', 'primary', () => startCall(true)));
  r2.append(btn('Share location', '', () => shareLocation(false)), live);
  root.append(perms, r0, el('h2', '', 'Call'), r1, el('h2', '', 'Location'), r2,
    el('p', 'hint', 'Your browser asks for permission the first time. Calls, voice notes and locations go straight to the other device, not through a server.'));
  refreshPerms();
})();

/* ---------- QR scanner (native BarcodeDetector, or bundled jsQR everywhere else) ---------- */
let scanStream = null, scanTimer = null, detector = null;
async function readQR(src) {
  if ('BarcodeDetector' in window) {
    detector = detector || new BarcodeDetector({ formats: ['qr_code'] });
    const r = await detector.detect(src); return r[0] ? r[0].rawValue : null;
  }
  if (typeof jsQR === 'undefined') return null;
  const w = src.videoWidth || src.naturalWidth, h = src.videoHeight || src.naturalHeight;
  if (!w || !h) return null;
  const k = Math.min(1, 640 / w), c = readQR.canvas || (readQR.canvas = document.createElement('canvas'));
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, 0, 0, c.width, c.height);
  const q = jsQR(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
  return q ? q.data : null;
}
function stopScan() { clearInterval(scanTimer); scanStream?.getTracks().forEach((t) => t.stop()); scanStream = null; $('scanBox').hidden = true; $('scanVideo').classList.remove('mirror'); }
async function startScan() {
  if (!navigator.mediaDevices?.getUserMedia) return toast('The camera needs a secure (https) page and a supported browser.');
  try {
    const v = $('scanVideo');
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    v.srcObject = scanStream; await v.play(); $('scanBox').hidden = false;
    const fm = (scanStream.getVideoTracks()[0].getSettings() || {}).facingMode;
    v.classList.toggle('mirror', fm !== 'environment');   // mirror front cameras and webcams, never the rear camera (decoding is unaffected)
    let busy = false;
    scanTimer = setInterval(async () => {
      if (busy) return; busy = true;
      try {
        const raw = await readQR(v), c = raw && extractCode(raw);
        if (c && c.length >= 6) { stopScan(); $('codeInput').value = c; connectToCode(c); }
      } catch { /* keep scanning */ }
      busy = false;
    }, 250);
  } catch { stopScan(); toast('Camera access was blocked. Allow it in your browser settings.'); }
}

/* ---------- "Your code" card: tucked away while connected, opens as a pop-up ---------- */
function layoutCodeCard() {
  const card = $('codeCard'), connected = peers.size > 0;
  $('showCodeBtn').hidden = !connected;
  $('connectedHead').classList.toggle('clickable', connected);
  if (!connected) { closeCodeModal(); card.hidden = false; }
  else if ($('codeModal').hidden) card.hidden = true;
}
function openCodeModal() {
  if (!peers.size) return;
  const card = $('codeCard'); $('codeModalBody').append(card); card.hidden = false; $('codeModal').hidden = false;
}
function closeCodeModal() {
  if ($('codeModal').hidden) return;
  $('codeModal').hidden = true; $('side').prepend($('codeCard')); $('codeCard').hidden = peers.size > 0;
}
$('connectedHead').onclick = openCodeModal;
$('codeClose').onclick = closeCodeModal;
$('codeModal').addEventListener('click', (e) => { if (e.target === $('codeModal')) closeCodeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeCodeModal(); closeClaim(); } });

/* =====================================================================
   WORKSPACE + UI WIRING
   ===================================================================== */
function showTab(name) {
  activeTab = name;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll('#workBody [data-pane]').forEach((pn) => (pn.hidden = pn.dataset.pane !== name));
  $('xferBox').hidden = !['files', 'link'].includes(name);
  if (name === 'chat') clearUnread();
  if (name === 'admin') renderMonitor();
}
function refreshWorkspace() {
  const has = peers.size > 0, admin = isAdmin();
  layoutCodeCard();
  $('emptyWork').hidden = has || admin; $('workBody').hidden = !has && !admin;
  $('toRow').hidden = !has;
  document.querySelectorAll('#tabs [data-peer]').forEach((b) => (b.hidden = !has));
  if (!has && admin) showTab('admin'); else if (has && activeTab === 'admin' && !admin) showTab('files');
  else if (!has && !admin) showTab('files');
  else showTab(activeTab);
  refreshLocks(); updateRequests();
}
$('tabs').onclick = (e) => { const b = e.target.closest('button'); if (b && !b.hidden) showTab(b.dataset.tab); };
document.addEventListener('visibilitychange', () => { if (!document.hidden && activeTab === 'chat') clearUnread(); });

$('copyCode').onclick = () => myCode && copy(myCode, 'Code copied');
$('copyLink').onclick = () => myCode && copy(shareLink(myCode), 'Link copied');
$('revealBtn').onclick = () => { codeShown = !codeShown; showMyCode(); };
$('connectBtn').onclick = () => connectToCode($('codeInput').value);
$('scanBtn').onclick = startScan;
$('scanStop').onclick = stopScan;
$('codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && connectToCode($('codeInput').value));
$('codeInput').addEventListener('input', (e) => { e.target.value = extractCode(e.target.value); });   // pasting a link keeps just the code
$('urlBtn').onclick = sendLink;
$('urlInput').addEventListener('keydown', (e) => e.key === 'Enter' && sendLink());

// Switch / claim code dialog
const closeClaim = () => { $('claimModal').hidden = true; $('claimError').hidden = true; $('claimInput').value = ''; };
$('switchBtn').onclick = () => { $('claimModal').hidden = false; $('claimInput').focus(); };
$('claimCancel').onclick = closeClaim;
$('claimInput').addEventListener('input', (e) => { e.target.value = extractCode(e.target.value); });
$('claimGo').onclick = async () => {
  if (await claimCode($('claimInput').value)) return closeClaim();
  $('claimError').textContent = 'That code can’t be claimed.'; $('claimError').hidden = false;
};
$('claimInput').addEventListener('keydown', (e) => e.key === 'Enter' && $('claimGo').click());
$('claimRandom').onclick = () => { closeClaim(); startPeer(''); };

// Files: picker, folder, camera photo, drag and drop, paste
const dz = $('dropzone'), fi = $('fileInput'), fo = $('folderInput');
$('filesBtn').onclick = () => fi.click();
$('folderBtn').onclick = () => fo.click();
$('photoBtn').onclick = () => $('photoInput').click();
$('photoInput').onchange = (e) => { offerFiles([...e.target.files]); e.target.value = ''; };
dz.onclick = (e) => { if (!e.target.closest('button')) fi.click(); };
dz.onkeydown = (e) => { if (e.target === dz && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); fi.click(); } };
fi.onchange = () => { offerFiles([...fi.files]); fi.value = ''; };
fo.onchange = () => { offerFiles([...fo.files]); fo.value = ''; };
['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); }));
dz.addEventListener('drop', (e) => offerFiles([...e.dataTransfer.files]));
document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length && peers.size && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) offerFiles(files);
});
window.addEventListener('beforeunload', () => { try { peer && peer.destroy(); } catch { /* ignore */ } });

/* ---------- Start ---------- */
(async function init() {
  checkEmpty($('peerList'), 'No one yet. Share your code or QR, or join someone else’s.');
  checkEmpty($('transfers'), 'No transfers yet.'); renderAudit();
  const qs = new URLSearchParams(location.search);
  const hostParam = extractCode(qs.get('host') || ''), joinParam = extractCode(qs.get('code') || '');
  if (qs.has('host')) {                                // remove the secret from the address bar and history
    qs.delete('host'); history.replaceState(null, '', location.pathname + (qs.toString() ? '?' + qs : '') + location.hash);
  }
  if (joinParam) pendingJoin = joinParam;
  refreshWorkspace();
  const claim = hostParam && (await roleOf(hostParam)) ? hostParam : '';
  await startPeer(claim);
})();
