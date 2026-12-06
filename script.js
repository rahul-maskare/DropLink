/* =====================================================================
   DropLink – P2P file sharing (PeerJS / WebRTC). No backend storage.
   PeerJS's public cloud server is used ONLY for the WebRTC handshake;
   file bytes travel directly between browsers.

   Message protocol (all objects sent over the PeerJS data channel):
     sender -> host : {t:'hello'} {t:'offer',id,name,size} {t:'chunk',id,data}
                      {t:'done',id} {t:'cancel',id}
     host -> sender : {t:'welcome',peerNo} {t:'accept',id} {t:'decline',id}
   ===================================================================== */

const PREFIX = 'droplink-v1-';          // namespaces our IDs on the public PeerJS server
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alikes (0/O, 1/I)
const CHUNK = 64 * 1024;                // 64 KB per chunk
const MAX_BUFFER = 1024 * 1024;         // pause sending when 1 MB is queued

const $ = (id) => document.getElementById(id);
let mode = 'receive';
let peer = null;                        // current Peer instance
let hostCode = '';
let peerCounter = 0;                    // numbering for connected senders
let completedFlag = false;              // drives the "Completed" badge

/* ---------- Small helpers ---------- */
const fmtSize = (b) => {
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return b.toFixed(b < 10 ? 2 : 1) + ' ' + u[i];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const genCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => ALPHABET[n % 32]).join('');

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 4000);
}
async function copy(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); }
  catch { toast('Copy failed. Select the text and copy it manually.'); }
}
// Create an element with optional class and text (text set safely via textContent)
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
// Remove the "empty" placeholder when adding items, restore it when list empties
function addItem(list, li) { list.querySelector('.empty')?.remove(); list.appendChild(li); }
function checkEmpty(list, msg) { if (!list.children.length) addItem(list, el('li', 'empty', msg)); }

/* ---------- Status badge ---------- */
const labels = { disconnected: 'Disconnected', waiting: 'Waiting for peers', connected: 'Connected', transferring: 'Transferring', completed: 'Completed' };
function setStatus(s) { const b = $('status'); b.className = 'badge s-' + s; b.textContent = labels[s]; }

const hostPeers = new Map();            // conn.peer -> {conn, no}
const incoming = new Map();             // "connId:fileId" -> receive state
let senderConn = null;
const outgoing = new Map();             // fileId -> send state

function activeCount() {
  return [...incoming.values()].filter((x) => x.accepted && !x.finished).length +
         [...outgoing.values()].filter((x) => x.state === 'sending').length;
}
function refreshStatus() {
  const online = mode === 'receive' ? !!hostCode : !!senderConn;
  if (!online) return setStatus('disconnected');
  if (activeCount() > 0) return setStatus('transferring');
  if (completedFlag) return setStatus('completed');
  if (mode === 'receive') return setStatus(hostPeers.size ? 'connected' : 'waiting');
  setStatus('connected');
}

/* ---------- Progress row (shared by sender and receiver) ---------- */
function makeRow(list, name, size, note) {
  const li = el('li');
  const top = el('div', 'row');
  const info = el('div');
  info.append(el('div', 'fname', name), el('div', 'meta', fmtSize(size)));
  const state = el('span', 'meta', note);
  top.append(info, state);
  const bar = el('div', 'bar'); const fill = el('i'); bar.appendChild(fill);
  const stats = el('div', 'meta', '');
  li.append(top, bar, stats);
  addItem(list, li);
  let start = 0, lastPaint = 0;
  return {
    begin() { start = performance.now(); state.textContent = 'Transferring'; },
    update(done) {                       // throttled to ~10 repaints/second
      const now = performance.now();
      if (now - lastPaint < 100 && done < size) return;
      lastPaint = now;
      const pct = size ? Math.floor((done / size) * 100) : 100;
      const speed = done / Math.max((now - start) / 1000, 0.001);
      fill.style.width = pct + '%';
      stats.textContent = `${pct}% · ${fmtSize(done)} of ${fmtSize(size)} · ${fmtSize(speed)}/s`;
    },
    finish(msg) { bar.classList.add('done'); fill.style.width = '100%'; state.textContent = msg; stats.textContent = ''; },
    fail(msg) { bar.classList.add('fail'); state.textContent = msg; },
    note(msg) { state.textContent = msg; },
  };
}

/* =====================================================================
   RECEIVE / HOST MODE
   ===================================================================== */
function startHost(attempt = 0) {
  const code = genCode();
  const p = new Peer(PREFIX + code);
  peer = p;
  p.on('open', () => {
    hostCode = code;
    $('roomCode').textContent = code;
    refreshStatus();
  });
  p.on('connection', onIncomingConnection);
  p.on('error', (e) => {
    if (p !== peer) return;
    if (e.type === 'unavailable-id' && attempt < 5) { p.destroy(); return startHost(attempt + 1); } // code collision
    toast('Connection problem: ' + (e.type || e.message));
    hostCode = ''; refreshStatus();
  });
  p.on('disconnected', () => { if (p === peer && !p.destroyed) p.reconnect(); }); // lost signalling server
}

function onIncomingConnection(conn) {
  conn.on('open', () => {
    const no = ++peerCounter;
    hostPeers.set(conn.peer, { conn, no });
    renderPeers(); refreshStatus();
    conn.send({ t: 'welcome', peerNo: no });
  });
  conn.on('data', (m) => handleHostMessage(conn, m));
  conn.on('close', () => dropPeer(conn));
  conn.on('error', () => dropPeer(conn));
}

function dropPeer(conn) {
  if (!hostPeers.delete(conn.peer)) return;
  for (const [k, x] of incoming) {      // abort anything half-finished from that peer
    if (x.conn === conn && !x.finished) { x.finished = true; x.row.fail('Sender disconnected'); incoming.delete(k); }
  }
  document.querySelectorAll(`[data-peer="${conn.peer}"]`).forEach((n) => n.remove());
  checkEmpty($('requestList'), 'Requests to send you a file will appear here.');
  renderPeers(); refreshStatus();
}

function renderPeers() {
  const ul = $('peerList'); ul.innerHTML = '';
  for (const { no } of hostPeers.values()) {
    const li = el('li'); li.append(el('span', 'dot'), `Peer ${no} connected`); ul.appendChild(li);
  }
  checkEmpty(ul, 'No one has connected yet.');
}

function handleHostMessage(conn, m) {
  const entry = hostPeers.get(conn.peer);
  if (!entry || !m) return;
  const key = conn.peer + ':' + m.id;

  if (m.t === 'offer') {                // sender asks permission
    showRequest(conn, entry.no, m, key);
  } else if (m.t === 'chunk') {
    const x = incoming.get(key);
    if (!x || !x.accepted || x.finished) return;
    x.chunks.push(m.data);              // kept in memory until the file is complete
    x.received += m.data.byteLength;
    x.row.update(x.received);
  } else if (m.t === 'done') {
    const x = incoming.get(key);
    if (!x || x.finished) return;
    x.finished = true;
    if (x.received !== x.size) return x.row.fail('Incomplete transfer');
    const blob = new Blob(x.chunks);    // assemble and trigger download
    const a = el('a'); a.href = URL.createObjectURL(blob); a.download = x.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    x.chunks = []; incoming.delete(key);
    x.row.finish('Saved to your downloads');
    completedFlag = true; refreshStatus();
  } else if (m.t === 'cancel') {
    document.querySelector(`[data-key="${key}"]`)?.remove();
    checkEmpty($('requestList'), 'Requests to send you a file will appear here.');
  }
}

function showRequest(conn, peerNo, m, key) {
  const li = el('li'); li.dataset.peer = conn.peer; li.dataset.key = key;
  const row = el('div', 'row');
  const info = el('div');
  info.append(el('div', 'fname', m.name), el('div', 'meta', `${fmtSize(m.size)} from Peer ${peerNo}`));
  const actions = el('div', 'actions');
  const yes = el('button', 'btn accept', 'Accept'); yes.type = 'button';
  const no = el('button', 'btn decline', 'Decline'); no.type = 'button';
  actions.append(yes, no); row.append(info, actions); li.appendChild(row);
  addItem($('requestList'), li);
  toast(`Peer ${peerNo} wants to send ${m.name}`);

  yes.onclick = () => {
    li.remove(); checkEmpty($('requestList'), 'Requests to send you a file will appear here.');
    const r = makeRow($('recvTransfers'), m.name, m.size, `From Peer ${peerNo}`);
    r.begin(); r.update(0);
    incoming.set(key, { conn, name: m.name, size: m.size, chunks: [], received: 0, accepted: true, finished: false, row: r });
    completedFlag = false; refreshStatus();
    conn.send({ t: 'accept', id: m.id });
  };
  no.onclick = () => {
    li.remove(); checkEmpty($('requestList'), 'Requests to send you a file will appear here.');
    conn.send({ t: 'decline', id: m.id });
  };
}

/* =====================================================================
   SEND MODE
   ===================================================================== */
function connectToHost() {
  const code = $('codeInput').value.trim().toUpperCase();
  const err = $('connectError'); err.hidden = true;
  if (!/^[A-Z0-9]{6}$/.test(code)) return showConnectError('Enter the 6-character code exactly as shown on the receiver\u2019s screen.');

  teardown();
  $('connectBtn').disabled = true; $('connectBtn').textContent = 'Connecting…';
  const p = new Peer();
  peer = p;
  let opened = false;
  const timer = setTimeout(() => { if (!opened) { p.destroy(); showConnectError('Could not reach that code. Check it and make sure the receiver\u2019s tab is open.'); } }, 12000);

  p.on('open', () => {
    const conn = p.connect(PREFIX + code, { reliable: true });
    conn.on('open', () => {
      opened = true; clearTimeout(timer);
      senderConn = conn;
      $('connectedCode').textContent = code;
      $('connectBox').hidden = true; $('sendBox').hidden = false;
      $('connectBtn').disabled = false; $('connectBtn').textContent = 'Connect';
      conn.send({ t: 'hello' });
      refreshStatus();
    });
    conn.on('data', handleSenderMessage);
    conn.on('close', () => { if (senderConn === conn) { toast('The receiver disconnected.'); endSenderSession(); } });
    conn.on('error', () => showConnectError('Connection failed. Try again.'));
  });
  p.on('error', (e) => {
    clearTimeout(timer);
    showConnectError(e.type === 'peer-unavailable'
      ? 'No receiver is online with that code. Check the code and try again.'
      : 'Connection problem: ' + (e.type || e.message));
  });
}

function showConnectError(msg) {
  const err = $('connectError'); err.textContent = msg; err.hidden = false;
  $('connectBtn').disabled = false; $('connectBtn').textContent = 'Connect';
  teardown(); refreshStatus();
}

function endSenderSession() {
  for (const x of outgoing.values()) if (x.state !== 'done') { x.state = 'failed'; x.row.fail('Disconnected'); }
  teardown();
  $('sendBox').hidden = true; $('connectBox').hidden = false;
  refreshStatus();
}

function handleSenderMessage(m) {
  if (!m) return;
  if (m.t === 'welcome') $('myPeerName').textContent = 'Peer ' + m.peerNo;
  const x = outgoing.get(m.id);
  if (m.t === 'accept' && x) { x.state = 'queued'; x.row.note('Accepted, starting…'); sendQueue.push(x); pump(); }
  if (m.t === 'decline' && x) { x.state = 'declined'; x.row.fail('Declined by receiver'); }
}

/* Add files (from drop or picker) and ask the receiver for permission */
let nextId = 1;
function offerFiles(files) {
  if (!senderConn) return;
  for (const file of files) {
    const id = nextId++;
    const row = makeRow($('sendTransfers'), file.name, file.size, 'Waiting for approval');
    outgoing.set(id, { id, file, row, state: 'offered' });
    senderConn.send({ t: 'offer', id, name: file.name, size: file.size });
  }
}

/* Files are sent one at a time, in accepted order */
const sendQueue = []; let pumping = false;
async function pump() {
  if (pumping) return; pumping = true;
  while (sendQueue.length && senderConn) await sendFile(sendQueue.shift());
  pumping = false;
}

async function sendFile(x) {
  const conn = senderConn, { file, id } = x;
  x.state = 'sending'; completedFlag = false; refreshStatus(); x.row.begin();
  try {
    for (let off = 0; off < file.size; off += CHUNK) {
      const buf = await file.slice(off, off + CHUNK).arrayBuffer();
      // Back-pressure: wait while the data channel's buffer is full
      while (conn.dataChannel && conn.dataChannel.bufferedAmount > MAX_BUFFER) await sleep(25);
      if (senderConn !== conn) throw new Error('closed');
      conn.send({ t: 'chunk', id, data: buf });
      x.row.update(Math.min(off + CHUNK, file.size));
    }
    conn.send({ t: 'done', id });
    x.state = 'done'; x.row.finish('Sent'); completedFlag = true;
  } catch { x.state = 'failed'; x.row.fail('Transfer failed'); }
  refreshStatus();
}

/* =====================================================================
   Mode switching, teardown and UI wiring
   ===================================================================== */
function teardown() {
  const p = peer; peer = null; senderConn = null; hostCode = '';
  sendQueue.length = 0; pumping = false;
  if (p && !p.destroyed) p.destroy();
}

function setMode(next) {
  if (next === mode && peer) return;
  mode = next; teardown();
  hostPeers.clear(); incoming.clear(); outgoing.clear(); completedFlag = false;
  $('modeReceive').classList.toggle('active', mode === 'receive');
  $('modeSend').classList.toggle('active', mode === 'send');
  $('receivePanel').hidden = mode !== 'receive';
  $('sendPanel').hidden = mode !== 'send';
  if (mode === 'receive') {
    $('roomCode').textContent = '······';
    renderPeers();
    ['requestList', 'recvTransfers'].forEach((id) => { $(id).innerHTML = ''; });
    checkEmpty($('requestList'), 'Requests to send you a file will appear here.');
    checkEmpty($('recvTransfers'), 'No transfers yet.');
    startHost();
  } else {
    $('sendBox').hidden = true; $('connectBox').hidden = false; $('connectError').hidden = true;
    $('sendTransfers').innerHTML = ''; checkEmpty($('sendTransfers'), 'No transfers yet.');
  }
  refreshStatus();
}

$('modeReceive').onclick = () => setMode('receive');
$('modeSend').onclick = () => setMode('send');
$('copyCode').onclick = () => hostCode && copy(hostCode, 'Code copied');
$('copyLink').onclick = () => hostCode && copy(`${location.origin}${location.pathname}?code=${hostCode}`, 'Link copied');
$('connectBtn').onclick = connectToHost;
$('codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && connectToHost());
$('codeInput').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
$('disconnectBtn').onclick = endSenderSession;

const dz = $('dropzone'), fi = $('fileInput');
dz.onclick = () => fi.click();
dz.onkeydown = (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), fi.click());
fi.onchange = () => { offerFiles([...fi.files]); fi.value = ''; };
['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); }));
dz.addEventListener('drop', (e) => offerFiles([...e.dataTransfer.files]));
window.addEventListener('beforeunload', teardown);

/* ---------- Start: a ?code=XYZ123 link opens Send mode with the code filled in ---------- */
const urlCode = new URLSearchParams(location.search).get('code');
if (urlCode) {
  setMode('send');
  $('codeInput').value = urlCode.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
} else {
  setMode('receive');
}
