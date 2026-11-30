import { b64, unb64, newProfile, parseCode, channelId, seal, open } from './crypto.js';
import { LANGUAGES, TEXTS } from './i18n.js';
import { MAX_VOICE_SECONDS, MAX_VOICE_BYTES, duration, startRecording, cropPicture } from './media.js';

const SERVER = 'https://ntfy.sh';
const SENDING = 0, SENT = 1, FAILED = 2, DELIVERED = 2, SEEN = 3;
const MAX_PACKET = 2_000_000;

let db;
let state = { me: null, chats: [], since: 'all', lang: 'de', dark: matchMedia('(prefers-color-scheme: dark)').matches };
let view = { name: 'chats', chat: null };
let online = false;
const mediaUrls = new Map();
const root = document.getElementById('app');
let activeCall = null;
let incomingCall = null;
const callHistory = () => state.callHistory ||= [];
const recordCall = (chat, direction, status) => {
  callHistory().unshift({ id: uuid(), chatId: chat.id, name: title(chat), avatar: chat.avatar || '',
    time: Date.now(), direction, status });
  state.callHistory = callHistory().slice(0, 100);
  save();
};

// ---------- Texte ----------
function tr(german, ...args) {
  const index = LANGUAGES.findIndex(l => l[0] === state.lang) - 1;
  let value = index >= 0 ? TEXTS[german]?.[index] ?? german : german;
  for (const a of args) value = value.replace('%s', () => a);
  return value;
}

// ---------- Speicher (IndexedDB) ----------
const request = r => new Promise((ok, fail) => { r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error); });
async function openDb() {
  const r = indexedDB.open('shkruajApp', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('media'); };
  db = await request(r);
}
const store = (name, mode = 'readonly') => db.transaction(name, mode).objectStore(name);
const save = () => request(store('kv', 'readwrite').put(state, 'state')).catch(() => toast(tr('Speichern fehlgeschlagen')));
const putMedia = (key, blob) => request(store('media', 'readwrite').put(blob, key));
const getMedia = key => request(store('media').get(key));
function dropMedia(message) {
  if (!message.media) return;
  URL.revokeObjectURL(mediaUrls.get(message.media));
  mediaUrls.delete(message.media);
  request(store('media', 'readwrite').delete(message.media));
}
async function mediaUrl(key) {
  if (!mediaUrls.has(key)) {
    const blob = await getMedia(key);
    if (!blob) return '';
    if (!mediaUrls.has(key)) mediaUrls.set(key, URL.createObjectURL(blob));
  }
  return mediaUrls.get(key);
}

// ---------- Chats ----------
const chatBy = id => state.chats.find(c => c.id === id);
const title = c => c.name || tr('Kontakt %s', c.id.slice(0, 6));
const canWrite = c => !!c && !c.blocked && !c.blockedBy;
const uuid = () => crypto.randomUUID ? crypto.randomUUID() : b64(crypto.getRandomValues(new Uint8Array(16)));
function newChat(id, code, name, extra) {
  const chat = { id, code, name, messages: [], saved: false, visible: false, blocked: false, blockedBy: false, avatar: '', ...extra };
  state.chats.unshift(chat);
  return chat;
}
function append(chat, message) {
  chat.messages.push(message);
  chat.visible = true;
  state.chats.splice(state.chats.indexOf(chat), 1);
  state.chats.unshift(chat);
}
function preview(m) {
  if (!m) return tr('Noch keine Nachrichten');
  if (m.deleted) return tr('🚫 Nachricht gelöscht');
  if (m.kind === 'image') return tr('📷 Foto');
  if (m.kind === 'video') return tr('🎬 Video');
  if (m.kind === 'audio') return tr('🎤 Sprachnachricht (%s)', duration(m.seconds || 0));
  if (m.kind === 'call') return tr('📞 Anruf');
  return m.text;
}

// ---------- Senden ----------
async function transmit(chat, secret) {
  try {
    const body = await seal(state.me, chat.code, secret);
    // Große Pakete gehen als Anhang, wie in der Android-App
    const large = body.length > 3900;
    const url = `${SERVER}/shk_${chat.id}` + (large ? '?filename=media.bin' : '');
    const response = await fetch(url, { method: large ? 'PUT' : 'POST', body: new TextEncoder().encode(body) });
    return response.ok;
  } catch { return false; }
}

async function deliver(chat, m) {
  m.status = SENDING;
  render();
  const secret = { mid: m.id, name: state.me.name, text: m.kind === 'text' ? m.text : preview(m), av: state.me.av || '' };
  const field = { image: 'img', audio: 'audio' }[m.kind];
  if (field) {
    const blob = await getMedia(m.media);
    if (blob) secret[field] = b64(await blob.arrayBuffer());
    if (m.kind === 'audio') secret.sec = m.seconds;
  }
  const ok = (!field || secret[field]) && await transmit(chat, secret);
  m.status = ok ? SENT : FAILED;
  save();
  render();
}

function sendText(chat, value) {
  const clean = value.trim().slice(0, 800);
  if (!clean || !canWrite(chat)) return;
  const m = { id: uuid(), mine: true, kind: 'text', text: clean, time: Date.now(), status: SENDING, receipt: 0 };
  append(chat, m);
  save();
  deliver(chat, m);
}

/** Verkleinert ein Foto auf höchstens 1280 Pixel und etwa 300 KB; Standortdaten fallen weg. */
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    let side = 1280;
    for (let attempt = 0; attempt < 8; attempt++) {
      const scale = Math.min(1, side / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(ok => canvas.toBlob(ok, 'image/jpeg', 0.8 - attempt * 0.05));
      if (blob && blob.size <= 300_000) return blob;
      side = Math.round(side * 0.82);
    }
    return null;
  } finally { URL.revokeObjectURL(url); }
}

async function sendPhoto(chat, file) {
  const blob = await shrink(file).catch(() => null);
  if (!blob) return toast(tr('Bild konnte nicht geladen werden'));
  if (!canWrite(chat)) return;
  const m = { id: uuid(), mine: true, kind: 'image', media: uuid(), text: '', time: Date.now(), status: SENDING, receipt: 0 };
  await putMedia(m.media, blob);
  append(chat, m);
  save();
  deliver(chat, m);
}

// ---------- Sprachnachrichten ----------
let recording = null;
let starting = false;
async function record(chat) {
  if (starting || recording || !canWrite(chat)) return;
  starting = true;
  document.querySelectorAll('audio').forEach(a => a.pause());
  try {
    const voice = await startRecording();
    // Chat inzwischen verlassen: nichts aufnehmen
    if (!looking(chat.id) || !canWrite(chat)) return voice.cancel();
    const label = h('span', { class: 'grow', role: 'timer' });
    const bar = h('div', { class: 'recorder' },
      iconButton('close', tr('Aufnahme verwerfen'), () => stopRecording(false)), label,
      iconButton('send', tr('Sprachnachricht senden'), () => stopRecording(true), 'send'));
    const tick = () => {
      label.textContent = tr('● Aufnahme %s / %s', duration(voice.elapsed()), duration(MAX_VOICE_SECONDS));
      if (voice.elapsed() >= MAX_VOICE_SECONDS) stopRecording(true);
    };
    recording = { chat, voice, bar, timer: setInterval(tick, 200) };
    tick();
    render();
  } catch (error) {
    toast(error.name === 'NotAllowedError' ? tr('Bitte Mikrofon in den App-Einstellungen erlauben') : tr('Aufnahme nicht möglich'));
  } finally { starting = false; }
}

async function stopRecording(send) {
  const current = recording;
  if (!current) return;
  recording = null;
  clearInterval(current.timer);
  if (!send) { current.voice.cancel(); render(); return; }
  const result = await current.voice.finish();
  render();
  const { chat } = current;
  if (!result || !canWrite(chat)) return;
  if (result.blob.size > MAX_VOICE_BYTES) return toast(tr('Aufnahme nicht möglich'));
  const m = { id: uuid(), mine: true, kind: 'audio', media: uuid(), seconds: result.seconds, text: '', time: Date.now(), status: SENDING, receipt: 0 };
  await putMedia(m.media, result.blob);
  append(chat, m);
  save();
  deliver(chat, m);
}

// ---------- Eigenes Profilbild ----------
// Das Bild bekommen nur Kontakte und Personen, denen man selbst geschrieben hat
const sharesAvatar = c => canWrite(c) && (c.saved || c.messages.some(m => m.mine));
const avatarSent = new Map();
async function sendAvatar(chat) {
  const version = state.me.av || '';
  const secret = { type: 'avatar', av: version };
  if (version) secret.pic = b64(unb64(state.me.avatar.split(',')[1].replace(/=+$/, '')));
  avatarSent.set(chat.id, { version, time: Date.now() });
  if (!await transmit(chat, secret)) avatarSent.delete(chat.id);
}
async function setMyAvatar(blob) {
  if (blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    state.me.av = [...hash.subarray(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('');
    state.me.avatar = 'data:image/jpeg;base64,' + b64std(bytes);
  } else state.me.av = state.me.avatar = '';
  await save();
  render();
  for (const chat of state.chats.filter(sharesAvatar)) await sendAvatar(chat);
}
async function chooseAvatar(file) {
  try {
    const blob = await cropPicture(file, { title: tr('Profilbild anpassen'), cancel: tr('Abbrechen'), rotate: tr('Drehen'), done: tr('Fertig') });
    if (blob) await setMyAvatar(blob);
  } catch { toast(tr('Bild konnte nicht geladen werden')); }
}

async function deleteForAll(chat, m) {
  if (!await transmit(chat, { type: 'delete', target: m.id })) return toast(tr('Löschen fehlgeschlagen, bitte erneut versuchen'));
  markDeleted(m);
  save();
  render();
}
function markDeleted(m) {
  dropMedia(m);
  Object.assign(m, { deleted: true, text: '', kind: 'text', media: undefined });
}

// Blockierungen werden wiederholt, bis der andere sie erhalten hat
let syncing = false;
async function syncBlocks() {
  if (syncing) return;
  syncing = true;
  for (const chat of state.chats.filter(c => c.blockSync)) {
    const on = chat.blocked;
    if (await transmit(chat, { type: 'block', on }) && chat.blocked === on) chat.blockSync = false;
  }
  syncing = false;
  save();
}
function setBlocked(chat, value) {
  chat.blocked = value;
  chat.blockSync = true;
  save();
  render();
  syncBlocks();
}

// ---------- Häkchen ----------
let receiptTimer;
const looking = id => document.visibilityState === 'visible' && view.name === 'chat' && view.chat === id;
function scheduleReceipts() {
  clearTimeout(receiptTimer);
  receiptTimer = setTimeout(async () => {
    for (const chat of state.chats.filter(canWrite)) {
      const level = looking(chat.id) ? SEEN : DELIVERED;
      const waiting = chat.messages.filter(m => !m.mine && m.kind !== 'call' && m.receipt < level).slice(-50);
      if (!waiting.length) continue;
      const before = waiting.map(m => m.receipt);
      waiting.forEach(m => m.receipt = level);
      const secret = { type: 'receipt', mids: waiting.map(m => m.id.slice(3)), level };
      if (sharesAvatar(chat)) secret.av = state.me.av || '';
      const ok = await transmit(chat, secret);
      if (!ok) waiting.forEach((m, i) => m.receipt = before[i]);
      save();
    }
  }, 1500);
}

// ---------- Empfangen ----------
async function handle(body, time) {
  let packet;
  try { packet = await open(state.me, body); } catch { return; }
  const { code, data } = packet;
  const id = await channelId(code);
  let chat = chatBy(id);
  const type = data.type || '';
  if (type === 'block') {
    if (!chat && data.on) chat = newChat(id, code, '', {});
    if (chat) chat.blockedBy = !!data.on;
    return;
  }
  if (chat?.blocked) {
    if (!type) { chat.blockSync = true; syncBlocks(); }
    return;
  }
  if (type === 'receipt') {
    const level = Math.min(SEEN, Math.max(DELIVERED, data.level | 0));
    chat?.messages.forEach(m => { if (m.mine && data.mids?.includes(m.id)) m.receipt = Math.max(m.receipt, level); });
  } else if (type === 'delete') {
    const m = chat?.messages.find(x => x.id === 'in:' + data.target);
    if (m) markDeleted(m);
  } else if (type === 'callInvite' || type === 'call') {
    if (chat && canWrite(chat) && !activeCall && !incomingCall) showIncomingCall(chat, data.cid);
  } else if (type === 'rtc') {
    if (chat && activeCall?.chat.id === chat.id && data.cid === activeCall.id) await handleRtc(chat, data);
    else if (chat && incomingCall?.chat.id === chat.id && data.cid === incomingCall.id) {
      if (data.action === 'offer') incomingCall.pendingOffer = data;
      else if (data.action === 'ice') (incomingCall.pendingCandidates ||= []).push(data.candidate);
    }
  } else if (type === 'callEnd' || type === 'hangup') {
    if (chat && activeCall?.chat.id === chat.id && (!data.cid || data.cid === activeCall.id)) finishCall('beendet', false);
  } else if (type === 'avatarRequest') {
    const last = chat && avatarSent.get(chat.id);
    const recently = last && last.version === (state.me.av || '') && Date.now() - last.time < 60_000;
    if (chat && sharesAvatar(chat) && !recently) sendAvatar(chat);
  } else if (type === 'avatar') {
    if (!chat) return;
    if (data.av === '') chat.avatar = '';
    else if (typeof data.pic === 'string' && data.pic.length <= 200_000) {
      chat.avatar = 'data:image/jpeg;base64,' + b64std(unb64(data.pic));
      chat.avatarVersion = data.av;
    }
  } else if (!type && typeof data.mid === 'string' && typeof data.text === 'string') {
    const name = String(data.name || '').slice(0, 30);
    chat ||= newChat(id, code, name, {});
    chat.name ||= name;
    chat.blockedBy = false;
    const key = 'in:' + data.mid;
    if (chat.messages.some(m => m.id === key)) return;
    const m = { id: key, mine: false, kind: 'text', text: data.text.slice(0, 4000), time, status: SENT, receipt: 0 };
    for (const [field, kind, mime] of [['img', 'image', 'image/jpeg'], ['audio', 'audio', 'audio/mp4'], ['vid', 'video', 'video/mp4']]) {
      if (typeof data[field] !== 'string' || !data[field]) continue;
      m.kind = kind;
      m.media = uuid();
      m.seconds = Math.max(0, Math.min(600, data.sec | 0));
      await putMedia(m.media, new Blob([unb64(data[field])], { type: mime }));
    }
    append(chat, m);
  }
  // Profilbild des Kontakts nachladen, wenn es sich geändert hat
  if (chat && typeof data.av === 'string' && type !== 'avatar') {
    if (data.av === '') chat.avatar = '';
    else if ((data.av !== chat.avatarVersion || !chat.avatar) && (chat.avatarWanted !== data.av || Date.now() - (chat.avatarAsked || 0) > 600_000)) {
      chat.avatarWanted = data.av;
      chat.avatarAsked = Date.now();
      transmit(chat, { type: 'avatarRequest' });
    }
  }
}
function b64std(bytes) { const s = b64(bytes).replace(/-/g, '+').replace(/_/g, '/'); return s + '='.repeat((4 - s.length % 4) % 4); }

async function receive(event) {
  if (!event.id) return;
  let body = event.message || '';
  if (event.attachment) {
    const url = String(event.attachment.url || '');
    body = '';
    if (url.startsWith(SERVER + '/file/')) {
      const response = await fetch(url);
      if (response.ok) {
        const blob = await response.blob();
        if (blob.size <= MAX_PACKET) body = await blob.text();
      } else if (![403, 404, 410].includes(response.status)) throw new Error('download');
    }
  }
  await handle(body, (event.time || 0) * 1000);
  state.since = event.id;
  await save();
  render();
  scheduleReceipts();
}

let connection;
// Ereignisse nacheinander verarbeiten, auch wenn gerade neu verbunden wird
let queue = Promise.resolve();
const enqueue = event => queue = queue.catch(() => {}).then(() => receive(event));
function setOnline(value) {
  if (online === value) return;
  online = value;
  if (view.name === 'settings') render();
}
/** Hält die Verbindung offen, solange die App läuft. */
async function listen() {
  connection?.abort();
  const mine = connection = new AbortController();
  const id = await channelId(state.me.code);
  while (!mine.signal.aborted) {
    const attempt = new AbortController();
    const stop = () => attempt.abort();
    mine.signal.addEventListener('abort', stop);
    let watchdog;
    const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(stop, 90_000); };
    try {
      alive();
      const response = await fetch(`${SERVER}/shk_${id}/json?since=${encodeURIComponent(state.since)}`, { signal: attempt.signal, cache: 'no-store' });
      if (!response.ok) throw new Error('status');
      setOnline(true);
      syncBlocks();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!mine.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        alive();
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (!line) continue;
          const event = JSON.parse(line);
          if (event.event === 'message' && !mine.signal.aborted) await enqueue(event);
        }
      }
    } catch { /* Verbindung verloren: gleich erneut versuchen */ }
    clearTimeout(watchdog);
    stop();
    mine.signal.removeEventListener('abort', stop);
    if (mine.signal.aborted) return;
    setOnline(false);
    await new Promise(ok => setTimeout(ok, 5000));
  }
}


// ---------- Audioanrufe (WebRTC über den verschlüsselten Chatkanal) ----------
const rtcConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
function callOverlay(chat, connecting = false) {
  document.getElementById('active-call-ui')?.remove();
  const layer = h('section', { id: 'active-call-ui', class: 'call-screen' });
  if (chat.avatar) layer.style.backgroundImage = `linear-gradient(#0008,#0009),url("${chat.avatar}")`;
  const name = h('h2', {}, title(chat));
  const status = h('p', { class: 'call-status' }, connecting ? tr('verbinde…') : tr('verbunden'));
  const controls = h('div', { class: 'call-controls' });
  const speaker = h('button', { type: 'button', class: 'call-control speaker', 'aria-label': tr('Lautsprecher umschalten'), onclick: async () => {
    if (!activeCall) return;
    activeCall.speaker = !activeCall.speaker;
    speaker.classList.toggle('selected', activeCall.speaker);
    speaker.setAttribute('aria-label', activeCall.speaker ? tr('Zum Hörer wechseln') : tr('Zum Lautsprecher wechseln'));
    const audio = document.getElementById('remote-call-audio');
    if (audio?.setSinkId) {
      try {
        const outputs = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audiooutput');
        const keywords = activeCall.speaker ? /speaker|lautsprecher|built-in|default/i : /earpiece|hörer|receiver/i;
        const target = outputs.find(device => keywords.test(device.label) && device.deviceId !== audio.sinkId);
        if (target) await audio.setSinkId(target.deviceId);
        else toast(tr('Die Audioausgabe wird von deinem Gerät gesteuert'));
      } catch { toast(tr('Die Audioausgabe wird von deinem Gerät gesteuert')); }
    } else toast(tr('Die Audioausgabe wird von deinem Gerät gesteuert'));
  } }, icon('speaker'));
  const hang = h('button', { type: 'button', class: 'call-control hangup', 'aria-label': tr('Auflegen'), onclick: () => finishCall('beendet', true) }, icon('phoneOff'));
  controls.append(speaker, hang);
  layer.append(name, status, controls);
  root.append(layer);
  return { layer, status };
}
function showIncomingCall(chat, cid) {
  incomingCall = { chat, id: String(cid || uuid()) };
  const dialog = h('dialog', { class: 'sheet incoming-call' },
    h('h2', {}, tr('Eingehender Anruf')),
    h('div', { class: 'center' }, avatar(chat), h('strong', {}, title(chat))),
    h('div', { class: 'buttons' },
      h('button', { type: 'button', class: 'tonal', onclick: () => { dialog.close(); dialog.remove(); transmit(chat, { type: 'callEnd', cid: incomingCall?.id }); incomingCall = null; recordCall(chat, 'in', 'abgelehnt'); } }, tr('Ablehnen')),
      h('button', { type: 'button', class: 'primary', onclick: async () => { dialog.close(); dialog.remove(); const call = incomingCall; await acceptCall(call.chat, call.id, call); incomingCall = null; } }, tr('Annehmen'))));
  document.body.append(dialog); dialog.showModal();
}
async function startCall(chat) {
  if (!canWrite(chat) || activeCall) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) return toast(tr('Anrufe werden von diesem Browser nicht unterstützt'));
  const call = activeCall = { id: uuid(), chat, pc: new RTCPeerConnection(rtcConfig), stream: null, candidates: [], started: Date.now(), direction: 'out' };
  try {
    call.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    call.stream.getTracks().forEach(track => call.pc.addTrack(track, call.stream));
    call.pc.onicecandidate = e => { if (e.candidate) transmit(chat, { type: 'rtc', action: 'ice', cid: call.id, candidate: e.candidate.toJSON() }); };
    call.pc.ontrack = e => attachRemoteAudio(e.streams[0]);
    call.pc.onconnectionstatechange = () => {
      if (activeCall === call && ['failed', 'disconnected'].includes(call.pc.connectionState)) finishCall('unterbrochen', true);
      if (activeCall === call && call.pc.connectionState === 'connected') {
        const ui = document.querySelector('#active-call-ui .call-status'); if (ui) ui.textContent = tr('verbunden');
      }
    };
    call.ui = callOverlay(chat, true);
    recordCall(chat, 'out', 'ausgehend');
    await transmit(chat, { type: 'callInvite', cid: call.id });
    const offer = await call.pc.createOffer();
    await call.pc.setLocalDescription(offer);
    await transmit(chat, { type: 'rtc', action: 'offer', cid: call.id, sdp: call.pc.localDescription });
  } catch (error) {
    finishCall('fehlgeschlagen', false);
    toast(tr('Anruf konnte nicht gestartet werden'));
  }
}
async function acceptCall(chat, id, invitation) {
  if (activeCall || !navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) return;
  const call = activeCall = { id, chat, pc: new RTCPeerConnection(rtcConfig), stream: null, candidates: [], started: Date.now(), direction: 'in' };
  try {
    call.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    call.stream.getTracks().forEach(track => call.pc.addTrack(track, call.stream));
    call.pc.onicecandidate = e => { if (e.candidate) transmit(chat, { type: 'rtc', action: 'ice', cid: id, candidate: e.candidate.toJSON() }); };
    call.pc.ontrack = e => attachRemoteAudio(e.streams[0]);
    call.pc.onconnectionstatechange = () => {
      if (activeCall === call && ['failed', 'disconnected'].includes(call.pc.connectionState)) finishCall('unterbrochen', true);
      if (activeCall === call && call.pc.connectionState === 'connected') {
        const ui = document.querySelector('#active-call-ui .call-status'); if (ui) ui.textContent = tr('verbunden');
      }
    };
    call.ui = callOverlay(chat, true);
    recordCall(chat, 'in', 'angenommen');
    const offerData = invitation?.pendingOffer;
    if (offerData) await handleRtc(chat, offerData);
    for (const candidate of (invitation?.pendingCandidates || [])) await call.pc.addIceCandidate(candidate);
  } catch { finishCall('fehlgeschlagen', false); toast(tr('Mikrofon nicht verfügbar')); }
}
function attachRemoteAudio(stream) {
  let audio = document.getElementById('remote-call-audio');
  if (!audio) { audio = h('audio', { id: 'remote-call-audio', autoplay: true, playsinline: true }); document.body.append(audio); }
  audio.srcObject = stream;
  audio.play().catch(() => {});
}
async function handleRtc(chat, data) {
  const call = activeCall;
  if (!call || call.chat.id !== chat.id || data.cid !== call.id) return;
  try {
    if (data.action === 'offer') {
      await call.pc.setRemoteDescription(data.sdp);
      const answer = await call.pc.createAnswer();
      await call.pc.setLocalDescription(answer);
      await transmit(chat, { type: 'rtc', action: 'answer', cid: call.id, sdp: call.pc.localDescription });
      for (const candidate of call.candidates.splice(0)) await call.pc.addIceCandidate(candidate);
    } else if (data.action === 'answer') {
      await call.pc.setRemoteDescription(data.sdp);
      for (const candidate of call.candidates.splice(0)) await call.pc.addIceCandidate(candidate);
    } else if (data.action === 'ice' && data.candidate) {
      if (call.pc.remoteDescription) await call.pc.addIceCandidate(data.candidate);
      else call.candidates.push(data.candidate);
    }
  } catch { finishCall('Verbindungsfehler', true); }
}
function finishCall(status, notify) {
  const call = activeCall;
  if (!call) return;
  activeCall = null;
  if (notify) transmit(call.chat, { type: 'callEnd', cid: call.id });
  call.stream?.getTracks().forEach(track => track.stop());
  call.pc?.close();
  document.getElementById('remote-call-audio')?.remove();
  document.getElementById('active-call-ui')?.remove();
  const last = callHistory().find(x => x.chatId === call.chat.id && x.direction === call.direction);
  if (last) last.status = status;
  save();
  render();
}

// ---------- Oberfläche ----------
/** Baut ein Element. Texte werden nie als HTML eingefügt. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== undefined && value !== false) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return node;
}
const ICONS = {
  back: 'M15 5l-7 7 7 7', send: 'M4 12l16-8-6 16-3-6z', photo: 'M4 7h3l2-2h6l2 2h3v12H4z M12 10a3.5 3.5 0 100 7 3.5 3.5 0 000-7z',
  chat: 'M4 4h16v12H8l-4 4z', close: 'M6 6l12 12M18 6L6 18',
  mic: 'M12 3a3 3 0 00-3 3v5a3 3 0 006 0V6a3 3 0 00-3-3z M5 11a7 7 0 0014 0M12 18v3', settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4', person: 'M12 4a4 4 0 100 8 4 4 0 000-8z M4 20c1-4 4-6 8-6s7 2 8 6', more: 'M5 12h.01M12 12h.01M19 12h.01', phone: 'M22 16.92v3a2 2 0 01-2.18 2 19.8 19.8 0 01-8.63-3.07 19.5 19.5 0 01-6-6A19.8 19.8 0 012.12 4.18 2 2 0 014.11 2h3a2 2 0 012 1.72c.12.9.33 1.78.62 2.63a2 2 0 01-.45 2.11L8 9.73a16 16 0 006 6l1.27-1.28a2 2 0 012.11-.45c.85.29 1.73.5 2.63.62A2 2 0 0122 16.92z', phoneOff: 'M16 2l6 6m0-6l-6 6M2 8.5a19 19 0 002.6 4.4 19.5 19.5 0 006 6A19.8 19.8 0 0019 22a2 2 0 002-2v-3a2 2 0 00-1.72-2c-.9-.12-1.78-.33-2.63-.62a2 2 0 00-2.11.45L13.27 16a16 16 0 01-5.27-5.27l1.17-1.17', speaker: 'M11 5L6 9H2v6h4l5 4V5zm4.5 3.5a5 5 0 010 7m3-10a9 9 0 010 13'
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}
const iconButton = (name, label, onclick, cls = '') => h('button', { class: 'icon ' + cls, 'aria-label': label, type: 'button', onclick }, icon(name));
const avatar = c => h('div', { class: 'avatar' }, c.avatar ? h('img', { src: c.avatar, alt: '' }) : title(c).slice(0, 1).toUpperCase());
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function dayLabel(t) {
  const day = d => new Date(d).toDateString();
  const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
  if (day(t) === day(Date.now())) return tr('Heute');
  if (day(t) === day(yesterday)) return tr('Gestern');
  return new Date(t).toLocaleDateString();
}
function toast(message) {
  const node = h('div', { class: 'toast', role: 'status' }, message);
  (document.querySelector('dialog[open]') || document.body).append(node);
  setTimeout(() => node.remove(), 3500);
}
/** Menü von unten; actions: [Beschriftung, Funktion, hervorgehoben] */
function sheet(heading, actions, content) {
  const dialog = h('dialog', { class: 'sheet' });
  const close = () => { dialog.close(); dialog.remove(); };
  dialog.append(h('h2', {}, heading), content || '',
    ...actions.map(([label, run, strong]) => h('button', { type: 'button', class: strong ? 'primary' : 'row-button', onclick: async () => { if (await run() !== false) close(); } }, label)),
    h('button', { type: 'button', class: 'link', onclick: close }, tr('Abbrechen')));
  dialog.addEventListener('cancel', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
function go(name, chat = null) {
  stopRecording(false);
  view = { name, chat };
  screen = null;
  bubbles.clear();
  render(true);
  scheduleReceipts();
}
const header = (heading, back) => h('header', {}, back ? iconButton('back', tr('Zurück'), () => go(back)) : null, h('h1', {}, heading));
const tabs = () => h('nav', {}, ...[['chats', 'chat', tr('Chats')], ['calls', 'phone', tr('Anrufe')], ['settings', 'settings', tr('Einstellungen')]].map(([name, symbol, label]) =>
  h('button', { type: 'button', class: view.name === name ? 'active' : '', onclick: () => go(name) }, icon(symbol), h('span', {}, label))));

function onboarding() {
  const input = h('input', { type: 'text', maxlength: 30, placeholder: tr('Dein Name'), autocomplete: 'off' });
  const iphone = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const language = h('select', { 'aria-label': tr('Sprache'), onchange: e => { state.lang = e.target.value; render(true); } },
    ...LANGUAGES.map(([code, label]) => h('option', { value: code, selected: code === state.lang }, label)));
  return [h('main', { class: 'welcome' },
    h('img', { src: 'icon-192.png', alt: '', class: 'logo' }),
    h('h1', {}, tr('Willkommen bei shkruajApp')),
    iphone && !installed ? h('p', { class: 'hint' }, tr('Zuerst unten auf „Teilen“ und „Zum Home-Bildschirm“ tippen. Dann die App vom Home-Bildschirm öffnen und dort das Konto erstellen.')) : null,
    h('form', { onsubmit: async e => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name) return;
      state.me = { name, ...await newProfile() };
      await save();
      navigator.storage?.persist?.();
      listen();
      go('chats');
    } }, input, h('button', { class: 'primary' }, tr('Erstellen'))), language)];
}

function chatList() {
  const visible = state.chats.filter(c => c.visible);
  return [header('shkruajApp'), h('main', {},
    h('button', { type: 'button', class: 'tonal wide', onclick: () => go('contacts') }, icon('person'), tr('Kontaktbuch')),
    visible.length ? null : h('p', { class: 'empty' }, tr('Noch keine Chats. Öffne das Kontaktbuch.')),
    visible.map(c => {
      const last = c.messages.at(-1);
      return h('div', { class: 'item' },
        h('button', { type: 'button', class: 'item-main', onclick: () => go('chat', c.id) }, avatar(c),
          h('span', { class: 'grow' }, h('strong', {}, title(c)), h('small', {}, c.blocked ? tr('Blockiert') : preview(last))),
          last ? h('time', {}, clock(last.time)) : null),
        iconButton('more', tr('Menü'), () => sheet(title(c), [
          [tr('Chat löschen'), () => {
            c.messages.forEach(dropMedia);
            c.messages = [];
            c.visible = false;
            if (!c.saved && !c.blocked && !c.blockedBy) state.chats.splice(state.chats.indexOf(c), 1);
            save(); render();
          }],
          [c.blocked ? tr('Kontakt entblockieren') : tr('Kontakt blockieren'), () => setBlocked(c, !c.blocked)]
        ])));
    })), tabs()];
}

function addContact() {
  const code = h('input', { type: 'text', placeholder: tr('ID des Freundes'), autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
  const name = h('input', { type: 'text', placeholder: tr('Name'), maxlength: 30, autocomplete: 'off' });
  sheet(tr('Kontakt hinzufügen'), [[tr('Speichern'), async () => {
    const parsed = await parseCode(code.value);
    if (!parsed || parsed === state.me.code) { toast(tr('Ungültige ID oder deine eigene.')); return false; }
    const id = await channelId(parsed);
    const clean = name.value.trim();
    const chat = chatBy(id) || newChat(id, parsed, clean, {});
    chat.saved = true;
    chat.name = clean || chat.name;
    save(); render();
  }, true]], h('div', { class: 'fields' }, code, name));
}

function contacts() {
  const list = state.chats.filter(c => c.saved || c.blocked).sort((a, b) => title(a).localeCompare(title(b)));
  return [header(tr('Kontaktbuch'), 'chats'), h('main', {},
    h('button', { type: 'button', class: 'primary wide', onclick: addContact }, tr('Kontakt hinzufügen')),
    list.length ? null : h('p', { class: 'empty' }, tr('Noch keine Kontakte.')),
    list.map(c => h('div', { class: 'item' },
      h('button', { type: 'button', class: 'item-main', onclick: () => go('chat', c.id) }, avatar(c),
        h('span', { class: 'grow' }, h('strong', {}, title(c)), c.blocked ? h('small', {}, tr('Blockiert')) : null)),
      c.saved ? iconButton('more', tr('Menü'), () => sheet(title(c), [[tr('Kontakt löschen'), () => {
        c.saved = false;
        if (!c.visible && !c.blocked && !c.blockedBy) state.chats.splice(state.chats.indexOf(c), 1);
        save(); render();
      }]])) : null)))];
}

function mediaNode(m) {
  const node = m.kind === 'image' ? h('img', { class: 'media', alt: tr('📷 Foto') })
    : h(m.kind, { class: m.kind === 'video' ? 'media' : 'voice', controls: true, playsinline: true, preload: 'metadata' });
  mediaUrl(m.media).then(url => { if (url) node.src = url; });
  if (m.kind === 'audio') return h('div', { class: 'audio' }, node, h('small', {}, preview(m)));
  if (m.kind === 'image') node.addEventListener('click', () => {
    if (m.status === FAILED) return;
    const full = h('div', { class: 'full', onclick: () => full.remove() }, h('img', { src: node.src, alt: '' }));
    document.body.append(full);
  });
  return node;
}

// Nachrichten-Elemente werden wiederverwendet, damit Medien beim Aktualisieren weiterlaufen
const bubbles = new Map();
function bubble(chat, m) {
  const signature = [m.status, m.receipt, m.deleted, m.kind, state.lang].join();
  const key = chat.id + m.id;
  let entry = bubbles.get(key);
  if (!entry) {
    entry = { row: h('div', { class: 'message ' + (m.mine ? 'mine' : 'other') }), box: h('div', { class: 'bubble' }) };
    entry.row.append(entry.box);
    bubbles.set(key, entry);
  }
  if (entry.signature !== signature) {
    const sameContent = entry.kind === m.kind && !m.deleted && m.media;
    const content = sameContent ? entry.content
      : m.media && !m.deleted ? mediaNode(m)
      : h('p', {}, preview(m));
    const tick = !m.mine || m.deleted ? '' : m.receipt >= DELIVERED ? ' ✓✓' : m.status === SENDING ? ' …' : m.status === FAILED ? tr(' · Fehler, antippen') : ' ✓';
    const meta = h('div', { class: 'meta' }, h('time', {}, clock(m.time)), h('span', { class: m.receipt === SEEN && m.mine ? 'seen' : '' }, tick),
      h('button', { type: 'button', class: 'tiny', 'aria-label': tr('Nachricht löschen'), onclick: e => {
        e.stopPropagation();
        const actions = [];
        if (m.mine && !m.deleted && m.status === SENT && canWrite(chat)) actions.push([tr('Für alle löschen'), () => { deleteForAll(chat, m); }]);
        actions.push([tr('Für mich löschen'), () => { dropMedia(m); chat.messages.splice(chat.messages.indexOf(m), 1); bubbles.delete(key); save(); render(); }]);
        sheet(tr('Nachricht löschen'), actions);
      } }, icon('more')));
    entry.box.replaceChildren(content, meta);
    entry.box.onclick = () => { if (m.status === FAILED && canWrite(chat)) deliver(chat, m); };
    Object.assign(entry, { signature, content, kind: m.kind });
  }
  return entry.row;
}

let screen;
function chatView(chat) {
  if (screen?.key !== chat.id + state.lang) {
    const messages = h('main', { class: 'messages' });
    const input = h('textarea', { rows: 1, maxlength: 800, placeholder: tr('Nachricht') });
    const mic = iconButton('mic', tr('Sprachnachricht aufnehmen'), () => record(chat), 'send');
    const sendButton = h('button', { class: 'icon send', 'aria-label': tr('Senden'), hidden: true, onpointerdown: e => e.preventDefault() }, icon('send'));
    const toggle = () => { const empty = !input.value.trim(); mic.hidden = !empty; sendButton.hidden = empty; };
    input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = input.scrollHeight + 2 + 'px'; toggle(); });
    const file = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: e => { const f = e.target.files[0]; e.target.value = ''; if (f) sendPhoto(chat, f); } });
    const composer = h('form', { class: 'composer', onsubmit: e => { e.preventDefault(); if (!input.value.trim()) return; sendText(chat, input.value); input.value = ''; input.style.height = ''; toggle(); input.focus(); } },
      iconButton('photo', tr('Foto senden'), () => file.click()), input, mic, sendButton, file);
    const footer = h('footer', {});
    const head = h('header', {});
    screen = { key: chat.id + state.lang, nodes: [head, messages, footer], head, messages, footer, composer };
  }
  const { head, messages, footer, composer } = screen;
  head.replaceChildren(iconButton('back', tr('Zurück'), () => go('chats')), avatar(chat), h('h1', { class: 'name' }, title(chat)),
    iconButton('phone', tr('Anrufen'), () => startCall(chat), 'call-action'),
    ...(chat.saved ? [] : [h('button', { type: 'button', class: 'link', onclick: () => { chat.saved = true; save(); render(); } }, tr('Speichern'))]));
  const atBottom = !messages.isConnected || messages.scrollHeight - messages.scrollTop - messages.clientHeight < 120;
  const nodes = [];
  let day = '';
  for (const m of chat.messages) {
    const label = dayLabel(m.time);
    if (label !== day) nodes.push(h('div', { class: 'day' }, day = label));
    nodes.push(bubble(chat, m));
  }
  // Nur Abweichungen ändern
  nodes.forEach((node, i) => { if (messages.children[i] !== node) messages.insertBefore(node, messages.children[i] || null); });
  while (messages.children.length > nodes.length) messages.lastChild.remove();
  if (recording?.chat === chat && !canWrite(chat)) stopRecording(false);
  const wanted = canWrite(chat) ? (recording?.chat === chat ? recording.bar : composer) : h('div', { class: 'blocked' },
    h('p', {}, chat.blocked ? tr('Du hast diesen Kontakt blockiert.') : tr('Du wurdest blockiert und kannst nicht schreiben.')),
    chat.blocked ? h('button', { type: 'button', class: 'primary', onclick: () => setBlocked(chat, false) }, tr('Entblockieren')) : null);
  if (footer.firstChild !== wanted) footer.replaceChildren(wanted);
  const count = chat.messages.length;
  const grew = count !== screen.count;
  screen.count = count;
  if (atBottom || (grew && chat.messages.at(-1)?.mine)) requestAnimationFrame(() => messages.scrollTop = messages.scrollHeight);
  return screen.nodes;
}

function callsView() {
  const entries = callHistory();
  return [header(tr('Anrufe')), h('main', {},
    entries.length ? ...[] : null,
    ...entries.map(item => {
      const chat = chatBy(item.chatId);
      return h('div', { class: 'item call-entry' },
        avatar({ name: item.name, id: item.chatId, avatar: item.avatar || chat?.avatar || '' }),
        h('div', { class: 'grow' }, h('strong', {}, item.name),
          h('small', {}, `${item.direction === 'out' ? '↗ ' : '↙ '}${item.status} · ${new Date(item.time).toLocaleString()}`)),
        chat ? iconButton('phone', tr('Anrufen'), () => startCall(chat)) : null);
    })) , tabs()];
}

function settings() {
  const select = (label, value, options, change) => h('label', { class: 'setting' }, h('span', {}, label),
    h('select', { onchange: e => { change(e.target.value); save(); render(true); } },
      ...options.map(([v, text]) => h('option', { value: v, selected: v === value }, text))));
  // Einmalig und außerhalb der Ansicht, damit die Auswahl ein Neuzeichnen übersteht
  let picker = document.getElementById('picker');
  if (!picker) {
    picker = h('input', { id: 'picker', type: 'file', accept: 'image/*', hidden: true, onchange: e => { const f = e.target.files[0]; e.target.value = ''; if (f) chooseAvatar(f); } });
    document.body.append(picker);
  }
  return [header(tr('Einstellungen')), h('main', {},
    h('section', { class: 'card center' },
      h('button', { type: 'button', class: 'own', 'aria-label': tr('Profilbild ändern'), onclick: () => picker.click() },
        avatar({ name: state.me.name, id: '', avatar: state.me.avatar })),
      h('div', {},
        h('button', { type: 'button', class: 'link', onclick: () => picker.click() }, tr('Profilbild ändern')),
        state.me.avatar ? h('button', { type: 'button', class: 'link', onclick: () => setMyAvatar(null) }, tr('Entfernen')) : null),
      h('h2', {}, state.me.name),
      h('small', { class: online ? 'status on' : 'status' }, online ? tr('verbunden') : tr('verbinde…')),
      h('div', { class: 'code' }, h('strong', {}, tr('Deine ID')), h('span', {}, state.me.code)),
      h('div', { class: 'buttons' },
        h('button', { type: 'button', class: 'tonal', onclick: () => navigator.clipboard.writeText(state.me.code).then(() => toast(tr('ID kopiert'))) }, tr('ID kopieren')),
        navigator.share ? h('button', { type: 'button', class: 'primary', onclick: () => navigator.share({ text: state.me.code }).catch(() => {}) }, tr('Teilen')) : null)),
    h('section', { class: 'card' },
      select(tr('Farbe'), state.dark ? 'dark' : 'light', [['light', tr('Hellmodus')], ['dark', tr('Dunkelmodus')]], v => state.dark = v === 'dark'),
      select(tr('Sprache'), state.lang, LANGUAGES, v => state.lang = v)),
    h('p', { class: 'hint' }, tr('Neue Nachrichten kommen an, solange die App geöffnet ist.'))), tabs()];
}

let shown = '';
function render(force = false) {
  document.documentElement.dataset.theme = state.dark ? 'dark' : 'light';
  document.documentElement.lang = state.lang;
  document.querySelector('meta[name=theme-color]').content = state.dark ? '#110d0e' : '#fbf8f8';
  if (!state.me) { if (force) root.replaceChildren(...onboarding()); return; }
  if (view.name === 'chat' && !chatBy(view.chat)) view = { name: 'chats', chat: null };
  const key = view.name + view.chat;
  if (view.name === 'chat') {
    const nodes = chatView(chatBy(view.chat));
    if (nodes.some((n, i) => root.children[i] !== n)) root.replaceChildren(...nodes);
  } else {
    const scroll = key === shown ? root.querySelector('main')?.scrollTop : 0;
    root.replaceChildren(...{ chats: chatList, calls: callsView, contacts, settings }[view.name]());
    root.querySelector('main').scrollTop = scroll || 0;
  }
  if (key !== shown) { root.classList.remove('enter'); void root.offsetWidth; root.classList.add('enter'); }
  shown = key;
}

// ---------- Start ----------
async function start() {
  await openDb();
  const saved = await request(store('kv').get('state'));
  if (saved) state = { ...state, ...saved };
  // Beim Beenden unterbrochene Sendungen als Fehler zeigen
  state.chats.forEach(c => c.messages.forEach(m => { if (m.status === SENDING) m.status = FAILED; }));
  render(true);
  if (state.me) { listen(); scheduleReceipts(); }
  document.addEventListener('visibilitychange', () => {
    // iOS trennt Verbindungen im Hintergrund, deshalb neu verbinden
    if (document.visibilityState === 'hidden') stopRecording(false);
    else if (state.me) { listen(); scheduleReceipts(); }
  });
  addEventListener('online', () => state.me && listen());
  // iPhone: Höhe an die Tastatur anpassen, damit die Kopfzeile sichtbar bleibt
  window.visualViewport?.addEventListener('resize', () => {
    root.style.height = visualViewport.height + 'px';
    scrollTo(0, 0);
    const list = root.querySelector('.messages');
    if (list) list.scrollTop = list.scrollHeight;
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
start().catch(() => root.replaceChildren(h('p', { class: 'empty' }, 'shkruajApp konnte nicht starten. Bitte nicht im privaten Modus öffnen.')));
