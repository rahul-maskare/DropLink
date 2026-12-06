/* =====================================================================
   DropLink v2 – P2P files, chat and text sharing (PeerJS / WebRTC).
   PeerJS's public server only does the handshake; data goes browser to browser.

   Messages over the data channel:
     sender -> host : {t:'hello'} {t:'offer',id,name,size,mime} {t:'chunk',id,data}
                      {t:'done',id} {t:'cancel',id} {t:'chat',kind,text}
     host -> sender : {t:'welcome',peerNo} {t:'accept',id} {t:'decline',id} {t:'chat',kind,text}
     kind = 'msg' (chat bubble) or 'snippet' (text block with a Copy button)
   ===================================================================== */

// Optional PeerJS settings. To help connections across strict networks, add a TURN server, e.g.
// window.PEER_OPTIONS = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'turn:YOUR_TURN', username: 'u', credential: 'p' }] } };
const PEER_OPTIONS = window.PEER_OPTIONS || {};
const PREFIX = 'droplink-v1-';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  // no look-alikes
const CHUNK = 64 * 1024;
const MAX_BUFFER = 1024 * 1024;
const BIG = 500 * 1024 * 1024;   // no size limit; above this, Chrome/Edge offer to stream straight to a file (optional)
const PART = 8 * 1024 * 1024;    // received data is grouped into Blobs of this size, which browsers can keep on disk
const TITLE = 'DropLink';
const EMPTY_REQ = 'Requests to send you a file will appear here.';

const $ = (id) => document.getElementById(id);
let mode = 'receive', peer = null, hostCode = '', peerCounter = 0, completedFlag = false, unread = 0;

/* ---------- Helpers ---------- */
const fmtSize = (b) => {
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return b.toFixed(b < 10 ? 2 : 1) + ' ' + u[i];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sz = (s) => (s >= 0 ? fmtSize(s) : 'Size unknown');
const genCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => ALPHABET[n % 32]).join('');
const shareLink = (code) => `${location.origin}${location.pathname}?code=${code}`;

// Smart code reader: accepts "XYZ123", a full share link, or messy pasted text
function extractCode(s) {
  const m = String(s).match(/[?&]code=([A-Za-z0-9]{6})/);
  if (m) return m[1].toUpperCase();
  const c = String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return c.length >= 6 ? c.slice(0, 6) : c;
}
// Pick a colour tile for a file by extension
function kindOf(name) {
  const e = (name.split('.').pop() || '').toLowerCase();
  const g = { img: 'png jpg jpeg gif webp svg heic bmp', vid: 'mp4 mov mkv webm avi', aud: 'mp3 wav flac m4a ogg',
    doc: 'pdf doc docx txt ppt pptx xls xlsx csv md', zip: 'zip rar 7z tar gz', code: 'js ts html css json py java c cpp' };
  return Object.keys(g).find((k) => g[k].split(' ').includes(e)) || 'other';
}
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 4000);
}
async function copy(text, ok) {
  try { await navigator.clipboard.writeText(text); toast(ok); }
  catch { toast('Copy failed. Select the text and copy it manually.'); }
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;   // textContent keeps user text safe
  return e;
}
function addItem(list, li) { list.querySelector('.empty')?.remove(); list.appendChild(li); }
function checkEmpty(list, msg) { if (!list.children.length) addItem(list, el('li', 'empty', msg)); }

/* ---------- Status badge ---------- */
const labels = { disconnected: 'Disconnected', waiting: 'Waiting for peers', connected: 'Connected', transferring: 'Transferring', completed: 'Completed' };
function setStatus(s) { const b = $('status'); b.className = 'badge s-' + s; b.textContent = labels[s]; }

const hostPeers = new Map();   // conn.peer -> {conn, no}
const incoming = new Map();    // "peerId:fileId" -> receive state
const outgoing = new Map();    // fileId -> send state
let senderConn = null;

let wake = null;
async function keepAwake(on) {
  try {
    if (on && !wake && navigator.wakeLock) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => (wake = null)); }
    else if (!on && wake) { await wake.release(); wake = null; }
  } catch { /* not supported or denied */ }
}
function refreshStatus() {
  const online = mode === 'receive' ? !!hostCode : !!senderConn;
  const active = [...incoming.values()].some((x) => !x.finished) || [...outgoing.values()].some((x) => x.state === 'sending');
  keepAwake(online && active);
  if (!online) return setStatus('disconnected');
  if (active) return setStatus('transferring');
  if (completedFlag) return setStatus('completed');
  setStatus(mode === 'receive' && !hostPeers.size ? 'waiting' : 'connected');
}

/* ---------- Transfer row (progress, speed, thumbnail) ---------- */
function makeRow(list, name, size, note) {
  const li = el('li');
  const top = el('div', 'row'), file = el('div', 'file'), info = el('div');
  const ext = name.includes('.') ? name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE';
  info.append(el('div', 'fname', name), el('div', 'meta', sz(size)));
  file.append(el('span', 'ext ' + kindOf(name), ext), info);
  const state = el('span', 'meta', note);
  top.append(file, state);
  const bar = el('div', 'bar'), fill = el('i'); bar.appendChild(fill);
  const stats = el('div', 'meta');
  li.append(top, bar, stats);
  addItem(list, li);
  let start = 0, last = 0;
  return {
    begin() { start = performance.now(); state.textContent = 'Transferring'; if (size < 0) bar.classList.add('busy'); },
    update(done) {                                   // repaint at most ~10x per second
      const now = performance.now();
      if (now - last < 100 && !(size >= 0 && done >= size)) return;
      last = now;
      const speed = fmtSize(done / Math.max((now - start) / 1000, 0.001)) + '/s';
      if (size < 0) { stats.textContent = `${fmtSize(done)} · ${speed}`; return; }   // unknown total size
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
   Chat component (used by host with a peer picker, and by senders)
   ===================================================================== */
function Chat(root, onSend, multi) {
  const threads = new Map(); let cur = null;
  const pick = el('select'); pick.hidden = !multi; pick.setAttribute('aria-label', 'Choose who to chat with');
  const log = el('div', 'log'), ta = el('textarea');
  ta.rows = 2; ta.placeholder = 'Write a message…';
  const bSnip = el('button', 'btn', 'Share as text'), bSend = el('button', 'btn primary', 'Send');
  bSnip.type = bSend.type = 'button';
  const acts = el('div', 'actions'); acts.append(bSnip, bSend);
  const form = el('div', 'composer'); form.append(ta, acts);
  root.append(pick, log, form);

  const bubble = (m) => {
    const b = el('div', 'bubble ' + (m.mine ? 'mine' : 'theirs'));
    if (m.kind === 'snippet') {
      const c = el('button', 'mini', 'Copy'); c.type = 'button'; c.onclick = () => copy(m.text, 'Text copied');
      b.append(el('pre', '', m.text), c);
    } else b.append(el('span', '', m.text));
    b.append(el('time', '', m.time));
    return b;
  };
  const render = () => {
    log.innerHTML = '';
    const t = threads.get(cur);
    if (!t || !t.msgs.length) log.append(el('p', 'empty-chat', t ? 'No messages yet. Say hi, or share a link, password or note as text.' : 'Chat opens when someone connects.'));
    else t.msgs.forEach((m) => log.append(bubble(m)));
    log.scrollTop = log.scrollHeight;
    ta.disabled = bSend.disabled = bSnip.disabled = !(t && t.online);
  };
  function push(key, m) {
    const t = threads.get(key); if (!t) return;
    m.time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    t.msgs.push(m); if (key === cur) render();
  }
  const send = (kind) => {
    const text = ta.value.trim(); if (!text || !cur) return;
    onSend(cur, kind, text); push(cur, { kind, text, mine: true }); ta.value = '';
  };
  bSend.onclick = () => send('msg');
  bSnip.onclick = () => send('snippet');
  ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send('msg'); } };
  pick.onchange = () => { cur = pick.value; render(); };
  render();
  return {
    push,
    add(key, label) {
      threads.set(key, { label, msgs: [], online: true });
      const o = el('option', '', label); o.value = key; pick.append(o);
      if (!cur) { cur = key; pick.value = key; }
      render();
    },
    drop(key) {
      const t = threads.get(key); if (!t) return;
      t.online = false; [...pick.options].find((o) => o.value === key).textContent = t.label + ' (left)'; render();
    },
    reset() { threads.clear(); pick.innerHTML = ''; cur = null; render(); },
  };
}

// Unread marker: tab dot + page title, only when the chat isn't in view
function noteUnread() {
  const pane = $(mode === 'receive' ? 'hostChatPane' : 'sendChatPane');
  if (!pane.hidden && !document.hidden) return;
  unread++; document.title = `(${unread}) ${TITLE}`;
  $(mode === 'receive' ? 'hostChatTab' : 'sendChatTab').querySelector('.new').hidden = false;
}
const clearUnread = () => { unread = 0; document.title = TITLE; };

const hostChat = Chat($('hostChat'), (key, kind, text) => hostPeers.get(key)?.conn.send({ t: 'chat', kind, text }), true);
const senderChat = Chat($('sendChat'), (key, kind, text) => senderConn?.send({ t: 'chat', kind, text }), false);

/* ---------- QR code (needs the optional qrcode-generator script) ---------- */
function drawQR(text) {
  try {
    const q = qrcode(0, 'M'); q.addData(text); q.make();
    $('qrImg').src = q.createDataURL(6, 2); $('qrBox').hidden = false;
  } catch { $('qrBox').hidden = true; }
}

/* =====================================================================
   RECEIVE / HOST MODE
   ===================================================================== */
function startHost(attempt = 0) {
  const code = genCode(), p = new Peer(PREFIX + code, PEER_OPTIONS);
  peer = p;
  p.on('open', () => { hostCode = code; $('roomCode').textContent = code; drawQR(shareLink(code)); refreshStatus(); });
  p.on('connection', onIncomingConnection);
  p.on('error', (e) => {
    if (p !== peer) return;
    if (e.type === 'unavailable-id' && attempt < 5) { p.destroy(); return startHost(attempt + 1); }
    toast('Connection problem: ' + (e.type || e.message)); hostCode = ''; refreshStatus();
  });
  p.on('disconnected', () => { if (p === peer && !p.destroyed) p.reconnect(); });
}

function onIncomingConnection(conn) {
  conn.on('open', () => {
    const no = ++peerCounter;
    hostPeers.set(conn.peer, { conn, no });
    hostChat.add(conn.peer, 'Peer ' + no);
    renderPeers(); refreshStatus();
    conn.send({ t: 'welcome', peerNo: no });
  });
  conn.on('data', (m) => handleHostMessage(conn, m));
  conn.on('close', () => dropPeer(conn));
  conn.on('error', () => dropPeer(conn));
}

function dropPeer(conn) {
  if (!hostPeers.delete(conn.peer)) return;
  hostChat.drop(conn.peer);
  for (const [k, x] of incoming) if (x.conn === conn && !x.finished) { x.finished = true; x.writer?.abort().catch(() => {}); x.row.fail('Sender disconnected'); incoming.delete(k); }
  document.querySelectorAll(`[data-peer="${conn.peer}"]`).forEach((n) => n.remove());
  updateRequests(); renderPeers(); refreshStatus();
}

function renderPeers() {
  const ul = $('peerList'); ul.innerHTML = '';
  for (const { no } of hostPeers.values()) { const li = el('li'); li.append(el('span', 'dot'), `Peer ${no} connected`); ul.appendChild(li); }
  checkEmpty(ul, 'No one has connected yet. Share the code or QR.');
}
function updateRequests() {
  checkEmpty($('requestList'), EMPTY_REQ);
  $('acceptAll').hidden = $('requestList').querySelectorAll('li[data-key]').length < 2;
}

function handleHostMessage(conn, m) {
  const entry = hostPeers.get(conn.peer);
  if (!entry || !m) return;
  const key = conn.peer + ':' + m.id;

  if (m.t === 'chat') {
    hostChat.push(conn.peer, { kind: m.kind === 'snippet' ? 'snippet' : 'msg', text: String(m.text).slice(0, 20000) });
    noteUnread();
  } else if (m.t === 'offer') {
    showRequest(conn, entry.no, m, key);
  } else if (m.t === 'chunk') {
    const x = incoming.get(key);
    if (!x || x.finished) return;
    if (x.writer) x.queue = x.queue.then(() => x.writer.write(m.data)); else {   // group chunks into Blobs so huge files don't pile up in the JS heap
      x.chunks.push(m.data); x.pending += m.data.byteLength;
      if (x.pending >= PART) { x.parts.push(new Blob(x.chunks)); x.chunks = []; x.pending = 0; }
    }
    x.received += m.data.byteLength; x.row.update(x.received);
  } else if (m.t === 'done') {
    const x = incoming.get(key);
    if (!x || x.finished) return;
    x.finished = true; incoming.delete(key); refreshStatus();
    const total = typeof m.size === 'number' ? m.size : x.size;   // sender reports the final size
    if (total >= 0 && x.received !== total) { x.writer?.abort().catch(() => {}); return x.row.fail('Incomplete transfer'); }
    const ok = (msg) => { x.row.finish(msg); completedFlag = true; refreshStatus(); };
    if (x.writer) {   // large file: it was streamed to disk, just close it
      x.queue.then(() => x.writer.close()).then(() => ok('Saved to the location you chose')).catch(() => x.row.fail('Could not write the file'));
      return;
    }
    const blob = new Blob([...x.parts, ...x.chunks], { type: x.mime || '' });
    const url = URL.createObjectURL(blob), a = el('a');
    a.href = url; a.download = x.name; document.body.appendChild(a); a.click(); a.remove();
    if ((x.mime || '').startsWith('image/')) x.row.preview(url); else setTimeout(() => URL.revokeObjectURL(url), 60000);
    x.chunks = []; x.parts = [];
    ok('Saved to your downloads');
  } else if (m.t === 'cancel') {
    document.querySelector(`[data-key="${key}"]`)?.remove(); updateRequests();
    const x = incoming.get(key);
    if (x && !x.finished) { x.finished = true; x.writer?.abort().catch(() => {}); x.row.fail('Cancelled by sender'); incoming.delete(key); refreshStatus(); }
  }
}

function showRequest(conn, peerNo, m, key) {
  const li = el('li'); li.dataset.peer = conn.peer; li.dataset.key = key;
  const row = el('div', 'row'), file = el('div', 'file'), info = el('div'), actions = el('div', 'actions');
  info.append(el('div', 'fname', m.name), el('div', 'meta', `${sz(m.size)} from Peer ${peerNo}`));
  file.append(el('span', 'ext ' + kindOf(m.name), m.name.includes('.') ? m.name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE'), info);
  const yes = el('button', 'btn accept', 'Accept'), no = el('button', 'btn decline', 'Decline');
  yes.type = no.type = 'button';
  actions.append(yes, no); row.append(file, actions); li.appendChild(row);
  addItem($('requestList'), li); updateRequests();
  toast(`Peer ${peerNo} wants to send ${m.name}`);

  yes.onclick = async (e) => {
    let writer = null;
    // Big or unknown-size files stream straight to disk where allowed (Chrome/Edge), so movies don't fill memory
    if (e.isTrusted && window.showSaveFilePicker && m.size > BIG) {
      try { writer = await (await showSaveFilePicker({ suggestedName: m.name.split('/').pop() })).createWritable(); }
      catch { writer = null; }   // picker cancelled or unavailable: fall back to a normal download
    }
    li.remove(); updateRequests();
    const r = makeRow($('recvTransfers'), m.name, m.size, `From Peer ${peerNo}`);
    r.begin(); r.update(0);
    incoming.set(key, { conn, name: m.name, size: m.size, mime: m.mime, chunks: [], parts: [], pending: 0, writer, queue: Promise.resolve(), received: 0, finished: false, row: r });
    completedFlag = false; refreshStatus();
    conn.send({ t: 'accept', id: m.id });
  };
  no.onclick = () => { li.remove(); updateRequests(); conn.send({ t: 'decline', id: m.id }); };
}

/* =====================================================================
   SEND MODE
   ===================================================================== */
function showSession(on) {
  $('connectBox').hidden = on; $('connectedBox').hidden = !on;
  $('sendBox').hidden = !on; $('sendPanel').classList.toggle('solo', !on);
}

function connectToHost() {
  const code = extractCode($('codeInput').value);
  $('connectError').hidden = true;
  if (!/^[A-Z0-9]{6}$/.test(code)) return showConnectError('Enter the 6-character code, or paste the share link.');
  $('codeInput').value = code;
  teardown(); stopScan();
  $('connectBtn').disabled = true; $('connectBtn').textContent = 'Connecting…';
  const p = new Peer(PEER_OPTIONS);
  peer = p;
  let opened = false;
  const timer = setTimeout(() => { if (!opened) { p.destroy(); showConnectError('No answer from that code. Check it and make sure the receiver’s tab is open.'); } }, 12000);

  p.on('open', () => {
    const conn = p.connect(PREFIX + code, { reliable: true });
    conn.on('open', () => {
      opened = true; clearTimeout(timer); senderConn = conn;
      $('connectedCode').textContent = code;
      $('connectBtn').disabled = false; $('connectBtn').textContent = 'Connect';
      senderChat.add('host', 'Receiver');
      showSession(true); conn.send({ t: 'hello' }); refreshStatus();
    });
    conn.on('data', handleSenderMessage);
    conn.on('close', () => { if (senderConn === conn) { toast('The receiver disconnected.'); endSenderSession(); } });
    conn.on('error', () => showConnectError('Connection failed. Try again.'));
  });
  p.on('error', (e) => {
    clearTimeout(timer);
    showConnectError(e.type === 'peer-unavailable' ? 'No receiver is online with that code. Check the code and try again.' : 'Connection problem: ' + (e.type || e.message));
  });
}

function showConnectError(msg) {
  $('connectError').textContent = msg; $('connectError').hidden = false;
  $('connectBtn').disabled = false; $('connectBtn').textContent = 'Connect';
  teardown(); refreshStatus();
}

function endSenderSession() {
  for (const x of outgoing.values()) if (x.state !== 'done' && x.state !== 'declined') { x.abort?.abort(); x.state = 'failed'; x.row.fail('Disconnected'); }
  teardown(); senderChat.reset(); showSession(false); refreshStatus();
}

function handleSenderMessage(m) {
  if (!m) return;
  if (m.t === 'welcome') $('myPeerName').textContent = 'Peer ' + m.peerNo;
  if (m.t === 'chat') { senderChat.push('host', { kind: m.kind === 'snippet' ? 'snippet' : 'msg', text: String(m.text).slice(0, 20000) }); noteUnread(); }
  const x = outgoing.get(m.id);
  if (m.t === 'accept' && x) { x.state = 'queued'; x.row.note('Accepted, starting…'); sendQueue.push(x); pump(); }
  if (m.t === 'decline' && x) { x.state = 'declined'; x.row.fail('Declined by receiver'); x.abort?.abort(); }
}

/* Offer many files at once (picker, folder, drop or paste); each needs approval */
let nextId = 1;
function offerFiles(files) {
  if (!senderConn || !files.length) return;
  for (const f of files) {
    const id = nextId++, name = f.webkitRelativePath || f.name;
    outgoing.set(id, { id, file: f, row: makeRow($('sendTransfers'), name, f.size, 'Waiting for approval'), state: 'offered' });
    senderConn.send({ t: 'offer', id, name, size: f.size, mime: f.type });
  }
  toast(`${files.length} file${files.length > 1 ? 's' : ''} sent for approval`);
}

const sendQueue = []; let pumping = false;
async function pump() {
  if (pumping) return; pumping = true;
  while (sendQueue.length && senderConn) await sendFile(sendQueue.shift());
  pumping = false;
}

async function sendFile(x) {
  const conn = senderConn, { id } = x;
  x.state = 'sending'; completedFlag = false; refreshStatus(); x.row.begin();
  const out = async (buf, sent) => {
    while (conn.dataChannel && conn.dataChannel.bufferedAmount > MAX_BUFFER) await sleep(25);   // back-pressure
    if (senderConn !== conn) throw new Error('closed');
    conn.send({ t: 'chunk', id, data: buf }); x.row.update(sent);
  };
  try {
    let sent = 0;
    if (x.file) {                                   // local file: slice and send
      for (let off = 0; off < x.file.size; off += CHUNK) {
        const buf = await x.file.slice(off, off + CHUNK).arrayBuffer();
        sent = Math.min(off + CHUNK, x.file.size); await out(buf, sent);
      }
    } else {                                        // link: relay the download as it arrives (never stored whole)
      const reader = x.resp.body.getReader();
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        for (let o = 0; o < value.length; o += CHUNK) { const part = value.slice(o, o + CHUNK); sent += part.length; await out(part.buffer, sent); }
      }
    }
    conn.send({ t: 'done', id, size: sent });
    x.state = 'done'; x.row.finish('Sent'); completedFlag = true;
  } catch {
    x.abort?.abort(); x.state = 'failed'; x.row.fail('Transfer failed');
    try { conn.send({ t: 'cancel', id }); } catch { /* connection already gone */ }
  }
  refreshStatus();
}

/* ---------- Send from a direct link: this device downloads it and relays it, the link is never shared ---------- */
async function sendLink() {
  const err = $('urlError'); err.hidden = true;
  const btn = $('urlBtn'), idle = 'Fetch and send';
  const fail = (msg) => { err.textContent = msg; err.hidden = false; btn.disabled = false; btn.textContent = idle; };
  let u; try { u = new URL($('urlInput').value.trim()); } catch { return fail('Paste a full link that starts with https://'); }
  if (!senderConn) return fail('Connect to a receiver first.');
  if (u.protocol === 'http:' && location.protocol === 'https:') return fail('Browsers block http links on this https site. Use the https version of the link.');
  const proxy = $('proxyInput').value.trim();
  btn.disabled = true; btn.textContent = 'Checking link…';
  const abort = new AbortController();
  try {
    const resp = await fetch(proxy ? proxy + encodeURIComponent(u.href) : u.href, { signal: abort.signal });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const type = resp.headers.get('content-type') || '';
    if (type.includes('text/html')) { abort.abort(); throw new Error('HTML'); }   // a web page, not a file
    const len = parseInt(resp.headers.get('content-length'), 10);
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    let name = $('urlName').value.trim();
    if (!name) { try { name = decodeURIComponent(last); } catch { name = last; } }
    name = name || 'download';
    const id = nextId++, size = Number.isFinite(len) ? len : -1;
    outgoing.set(id, { id, resp, abort, row: makeRow($('linkTransfers'), name, size, 'Waiting for approval'), state: 'offered' });
    senderConn.send({ t: 'offer', id, name, size, mime: type });
    $('urlInput').value = ''; $('urlName').value = '';
    toast('Waiting for the receiver to accept. Keep this tab open.');
    btn.disabled = false; btn.textContent = idle;
  } catch (e) {
    fail(e.message === 'HTML' ? 'That link opens a web page, not a file. Use the direct download link.'
      : e.message.startsWith('HTTP') ? `The server answered ${e.message}. Check that the link still works.`
      : 'The browser couldn’t read that link. Many sites block downloads from other websites (CORS). Try another link, or set a proxy under “Link blocked?”.');
  }
}

/* ---------- QR scanner (Chrome/Edge/Android; other browsers can use the phone camera app) ---------- */
let scanStream = null, scanTimer = null, detector = null;

// Read a QR code from a <video> or <img>: the browser's BarcodeDetector when it exists,
// otherwise the bundled jsQR library, so scanning also works in Safari and Firefox.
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

function stopScan() {
  clearInterval(scanTimer); scanStream?.getTracks().forEach((t) => t.stop()); scanStream = null; $('scanBox').hidden = true;
}
async function startScan() {
  if (!navigator.mediaDevices?.getUserMedia) return toast('The camera needs a secure (https) page and a supported browser.');
  try {
    const v = $('scanVideo');
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    v.srcObject = scanStream; await v.play(); $('scanBox').hidden = false;
    let busy = false;
    scanTimer = setInterval(async () => {
      if (busy) return; busy = true;
      try {
        const raw = await readQR(v), c = raw && extractCode(raw);
        if (c && c.length === 6) { stopScan(); $('codeInput').value = c; connectToHost(); }
      } catch { /* keep scanning */ }
      busy = false;
    }, 250);
  } catch { stopScan(); toast('Camera access was blocked. Allow it in your browser settings.'); }
}

/* =====================================================================
   Mode switching and wiring
   ===================================================================== */
function teardown() {
  const p = peer; peer = null; senderConn = null; hostCode = '';
  sendQueue.length = 0; pumping = false;
  if (p && !p.destroyed) p.destroy();
}

function setMode(next) {
  if (next === mode && peer) return;
  mode = next; teardown(); stopScan();
  hostPeers.clear(); incoming.clear(); outgoing.clear(); completedFlag = false; clearUnread();
  hostChat.reset(); senderChat.reset();
  document.querySelectorAll('.new').forEach((n) => (n.hidden = true));
  $('modeReceive').classList.toggle('active', mode === 'receive');
  $('modeSend').classList.toggle('active', mode === 'send');
  $('receivePanel').hidden = mode !== 'receive';
  $('sendPanel').hidden = mode !== 'send';
  if (mode === 'receive') {
    $('roomCode').textContent = '······'; $('qrBox').hidden = true;
    ['requestList', 'recvTransfers'].forEach((id) => ($(id).innerHTML = ''));
    checkEmpty($('recvTransfers'), 'No transfers yet.'); updateRequests(); renderPeers();
    startHost();
  } else {
    showSession(false); $('connectError').hidden = true;
    ['sendTransfers', 'linkTransfers'].forEach((id) => { $(id).innerHTML = ''; checkEmpty($(id), 'No transfers yet.'); });
    $('urlError').hidden = true;
  }
  refreshStatus();
}

// Tabs (Files / Chat) inside each card
document.querySelectorAll('.tabs').forEach((tabs) => {
  tabs.onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    tabs.parentElement.querySelectorAll('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
    if (b.dataset.tab === 'chat') { b.querySelector('.new').hidden = true; clearUnread(); }
  };
});
document.addEventListener('visibilitychange', () => {
  const pane = $(mode === 'receive' ? 'hostChatPane' : 'sendChatPane');
  if (!document.hidden && !pane.hidden) clearUnread();
});

$('modeReceive').onclick = () => setMode('receive');
$('modeSend').onclick = () => setMode('send');
$('copyCode').onclick = () => hostCode && copy(hostCode, 'Code copied');
$('copyLink').onclick = () => hostCode && copy(shareLink(hostCode), 'Link copied');
$('acceptAll').onclick = () => $('requestList').querySelectorAll('.btn.accept').forEach((b) => b.click());
$('connectBtn').onclick = connectToHost;
$('scanBtn').onclick = startScan;
$('scanStop').onclick = stopScan;
$('disconnectBtn').onclick = endSenderSession;
$('urlBtn').onclick = sendLink;
$('urlInput').addEventListener('keydown', (e) => e.key === 'Enter' && sendLink());
$('codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && connectToHost());
$('codeInput').addEventListener('input', (e) => { e.target.value = extractCode(e.target.value); });  // pasting a link keeps just the code

// Files: picker, folder, drag and drop, paste
const dz = $('dropzone'), fi = $('fileInput'), fo = $('folderInput');
$('filesBtn').onclick = () => fi.click();
$('folderBtn').onclick = () => fo.click();
dz.onclick = (e) => { if (!e.target.closest('button')) fi.click(); };
dz.onkeydown = (e) => { if (e.target === dz && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); fi.click(); } };
fi.onchange = () => { offerFiles([...fi.files]); fi.value = ''; };
fo.onchange = () => { offerFiles([...fo.files]); fo.value = ''; };
['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); }));
dz.addEventListener('drop', (e) => offerFiles([...e.dataTransfer.files]));
document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (mode === 'send' && senderConn && files.length) offerFiles(files);
});
window.addEventListener('beforeunload', teardown);

/* ---------- Start. A ?code= link (or scanned QR) opens Send mode and connects automatically ---------- */
const urlCode = extractCode(new URLSearchParams(location.search).get('code') || '');
if (urlCode) { setMode('send'); $('codeInput').value = urlCode; connectToHost(); }
else setMode('receive');
