// Sprachanrufe über WebRTC, passend zur Android-App. Angebot und Antwort laufen verschlüsselt
// über denselben Weg wie Nachrichten; der Ton geht (DTLS-SRTP verschlüsselt) direkt zum Gegenüber.
import { duration } from './media.js';

export const ANSWERED = 0, MISSED = 1, DECLINED = 2, FAILED = 3;

/**
 * app: { tr, toast, send(chat, paket), chat(id), title(chat), canWrite(chat),
 *        log(eintrag), missed(chat, callId), quiet() }
 */
export function createCalls(app) {
  let call = null;
  const finished = new Set();
  let sounds, ringTimer, view;
  const speakerAudio = new Audio();
  speakerAudio.autoplay = true;

  // Browser erlauben Töne erst nach einer Berührung
  const unlock = () => {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return;
    sounds ||= new Context();
    if (sounds.state !== 'running') sounds.resume().catch(() => {});
  };
  document.addEventListener('pointerdown', unlock, { capture: true, passive: true });

  function beep(frequency, start, length) {
    const tone = sounds.createOscillator(), volume = sounds.createGain();
    tone.frequency.value = frequency;
    volume.gain.value = 0.12;
    tone.connect(volume).connect(sounds.destination);
    tone.start(sounds.currentTime + start);
    tone.stop(sounds.currentTime + start + length);
    call.tones.push(tone);
  }
  function ring(incoming) {
    const play = () => {
      if (!call || !sounds) return;
      if (incoming) { beep(880, 0, 0.4); beep(660, 0.5, 0.4); navigator.vibrate?.([800]); }
      else beep(425, 0, 1);
    };
    play();
    ringTimer = setInterval(play, incoming ? 2000 : 5000);
  }
  function stopRing() {
    clearInterval(ringTimer);
    navigator.vibrate?.(0);
    call?.tones.splice(0).forEach(t => { try { t.stop(); } catch { /* schon beendet */ } });
  }

  function limit(current, millis, message) {
    clearTimeout(current.timeout);
    current.timeout = setTimeout(() => {
      if (call !== current) return;
      if (current.phase === 'incoming') { app.missed(current.chat, current.id); end(false); }
      else { if (message) app.toast(app.tr(message)); end(true); }
    }, millis);
  }

  function create(chat, id, phase, incoming) {
    return { chat, id, phase, incoming, since: 0, speaker: false, sent: incoming, tones: [] };
  }

  function end(notify) {
    const current = call;
    if (!current) return;
    stopRing();
    call = null;
    finished.add(current.id);
    clearTimeout(current.timeout);
    clearTimeout(current.lost);
    clearInterval(current.clock);
    const seconds = current.since ? Math.floor((Date.now() - current.since) / 1000) : 0;
    const result = current.since ? ANSWERED
      : current.phase === 'incoming' ? (notify ? DECLINED : MISSED) : FAILED;
    app.log({ id: current.id, chatId: current.chat.id, incoming: current.incoming, time: Date.now(), result, seconds });
    current.peer?.close();
    current.stream?.getTracks().forEach(t => t.stop());
    speakerAudio.srcObject = null;
    current.lock?.release().catch(() => {});
    try { if (navigator.audioSession) navigator.audioSession.type = 'auto'; } catch { /* nicht unterstützt */ }
    view?.close();
    view?.remove();
    view = null;
    if (notify && current.sent) app.send(current.chat, { type: 'hangup', cid: current.id });
  }

  function fail() {
    if (!call) return;
    app.toast(app.tr('Anruf fehlgeschlagen'));
    end(true);
  }

  async function microphone() {
    app.quiet();
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch { /* nicht unterstützt */ }
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      app.toast(app.tr(error.name === 'NotAllowedError' ? 'Bitte Mikrofon in den App-Einstellungen erlauben' : 'Anruf fehlgeschlagen'));
      return null;
    }
  }

  async function keepAwake(current) {
    try {
      const lock = await navigator.wakeLock?.request('screen');
      if (call === current) current.lock = lock; else lock?.release();
    } catch { /* nicht unterstützt */ }
  }

  function openLine(current) {
    const peer = current.peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    current.stream.getTracks().forEach(t => peer.addTrack(t, current.stream));
    peer.ontrack = e => {
      if (call !== current) return;
      speakerAudio.srcObject = e.streams[0] || new MediaStream([e.track]);
      speakerAudio.play().catch(() => {});
    };
    peer.oniceconnectionstatechange = () => {
      if (call !== current) return;
      const state = peer.iceConnectionState;
      if (state === 'connected' || state === 'completed') {
        clearTimeout(current.lost);
        clearTimeout(current.timeout);
        stopRing();
        if (current.phase !== 'active') {
          current.phase = 'active';
          current.since = Date.now();
          current.clock = setInterval(draw, 500);
          route(false);
          draw();
        }
      } else if (state === 'disconnected') {
        clearTimeout(current.lost);
        current.lost = setTimeout(() => { if (call === current) fail(); }, 15_000);
      } else if (state === 'failed') fail();
    };
  }

  /** Angebot oder Antwort erstellen und kurz auf die möglichen Verbindungswege warten. */
  async function negotiate(current, offer) {
    const peer = current.peer;
    await peer.setLocalDescription(offer ? await peer.createOffer() : await peer.createAnswer());
    await new Promise(ok => {
      const check = () => { if (peer.iceGatheringState === 'complete') ok(); };
      peer.addEventListener('icegatheringstatechange', check);
      setTimeout(ok, 4000);
      check();
    });
    return peer.localDescription.sdp;
  }

  async function start(chat) {
    if (call || !app.canWrite(chat)) return;
    unlock();
    const current = call = create(chat, crypto.randomUUID(), 'outgoing', false);
    show();
    const stream = await microphone();
    if (call !== current) { stream?.getTracks().forEach(t => t.stop()); return; }
    if (!stream) return end(false);
    current.stream = stream;
    keepAwake(current);
    checkSpeaker(current);
    ring(false);
    limit(current, 50_000, 'Keine Antwort');
    try {
      openLine(current);
      const sdp = await negotiate(current, true);
      if (call !== current) return;
      current.sent = true;
      if (!await app.send(chat, { type: 'call', cid: current.id, sdp }) && call === current) fail();
    } catch { if (call === current) fail(); }
  }

  async function accept() {
    const current = call;
    if (!current || current.phase !== 'incoming' || current.accepting) return;
    current.accepting = true;
    unlock();
    // Direkt beim Antippen starten, damit das iPhone die Wiedergabe erlaubt
    speakerAudio.play().catch(() => {});
    const stream = await microphone();
    current.accepting = false;
    if (call !== current) { stream?.getTracks().forEach(t => t.stop()); return; }
    if (!stream) return;
    stopRing();
    current.stream = stream;
    current.phase = 'connecting';
    keepAwake(current);
    checkSpeaker(current);
    draw();
    limit(current, 30_000, 'Verbindung fehlgeschlagen');
    try {
      openLine(current);
      await current.peer.setRemoteDescription({ type: 'offer', sdp: current.offer });
      const sdp = await negotiate(current, false);
      if (call !== current) return;
      if (!await app.send(current.chat, { type: 'answer', cid: current.id, sdp }) && call === current) fail();
    } catch { if (call === current) fail(); }
  }

  /** Verarbeitet ein Anruf-Paket eines Kontakts. allowed: Dieser Kontakt darf klingeln. */
  function handle(chat, data, time, allowed) {
    const id = String(data.cid || '').slice(0, 64);
    if (!id) return;
    const current = call;
    const same = current && current.id === id && current.chat.id === chat.id;
    if (data.type === 'call') {
      if (finished.has(id) || current?.id === id) return;
      const sdp = typeof data.sdp === 'string' ? data.sdp : '';
      if (!allowed || !sdp || Date.now() - time > 60_000 || current) {
        finished.add(id);
        app.missed(chat, id);
        // Besetzt
        if (current && allowed) app.send(chat, { type: 'hangup', cid: id });
        return;
      }
      call = create(chat, id, 'incoming', true);
      call.offer = sdp;
      show();
      ring(true);
      limit(call, 45_000);
    } else if (data.type === 'answer') {
      if (!same || current.phase !== 'outgoing' || !current.peer || typeof data.sdp !== 'string') return;
      stopRing();
      current.phase = 'connecting';
      draw();
      limit(current, 30_000, 'Verbindung fehlgeschlagen');
      current.peer.setRemoteDescription({ type: 'answer', sdp: data.sdp }).catch(() => { if (call === current) fail(); });
    } else if (same) {
      if (current.phase === 'incoming') app.missed(chat, id);
      end(false);
    } else finished.add(id);
  }

  /** Der Hörer am Ohr, falls der Browser ihn zur Auswahl anbietet. */
  async function earpiece() {
    if (!speakerAudio.setSinkId) return null;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.find(d => d.kind === 'audiooutput' && /receiver|earpiece|hörer/i.test(d.label) && !/speaker|lautsprecher|kopfhörer/i.test(d.label)) || null;
    } catch { return null; }
  }

  /** Lautsprecher oder leise am Ohr. Nicht jeder Browser lässt das zu. */
  async function route(speaker) {
    const ear = await earpiece();
    if (!ear) return false;
    try {
      await speakerAudio.setSinkId(speaker ? '' : ear.deviceId);
      return true;
    } catch { return false; }
  }

  /** Prüft nach der Mikrofon-Erlaubnis, ob die Lautsprecher-Taste etwas bewirken kann. */
  async function checkSpeaker(current) {
    const possible = !!await earpiece();
    if (call !== current) return;
    current.canSwitch = possible;
    draw();
  }

  async function toggleSpeaker() {
    const current = call;
    if (!current) return;
    const wanted = !current.speaker;
    if (!await route(wanted)) return app.toast(app.tr('Umschalten ist auf diesem Gerät nicht möglich'));
    current.speaker = wanted;
    draw();
  }

  // ---------- Anrufansicht: Profilbild als Hintergrund, unten Name und Tasten ----------
  const ICONS = {
    phone: 'M6.6 10.8a15 15 0 006.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.2.4 2.4.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.6 21 3 13.4 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.2.2 2.4.6 3.6.1.4 0 .7-.2 1z',
    speaker: 'M4 9v6h4l5 4V5L8 9z M16 9a4 4 0 010 6 M18.500 6.500a8 8 0 010 11'
  };
  function button(icon, label, cls, onclick) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'call-button ' + cls;
    node.setAttribute('aria-label', label);
    node.onclick = onclick;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[icon]);
    svg.append(path);
    node.append(svg);
    return node;
  }
  const part = (tag, cls, text) => {
    const node = document.createElement(tag);
    node.className = cls;
    if (text) node.textContent = text;
    return node;
  };
  function show() {
    view = part('dialog', 'call');
    view.addEventListener('cancel', e => e.preventDefault());
    // Die Zurück-Taste darf die Anrufansicht nicht schließen, solange der Anruf läuft
    view.addEventListener('close', () => { if (call && view?.isConnected && !view.open) view.showModal(); });
    const name = app.title(call.chat);
    let picture;
    if (call.chat.avatar) {
      picture = part('img', 'call-picture');
      picture.src = call.chat.avatar;
      picture.alt = '';
    } else picture = part('div', 'call-letter', name.slice(0, 1).toUpperCase());
    const panel = part('div', 'call-panel');
    panel.append(part('h2', '', name), part('p', 'call-state'), part('div', 'call-buttons'));
    view.append(picture, part('div', 'call-shade'), panel);
    document.body.append(view);
    view.showModal();
    draw();
  }
  function draw() {
    if (!call || !view) return;
    const { phase, speaker } = call;
    view.querySelector('.call-state').textContent = phase === 'active' ? duration((Date.now() - call.since) / 1000)
      : app.tr({ outgoing: 'Wird angerufen…', incoming: 'Eingehender Anruf', connecting: 'Verbinde…' }[phase]);
    const row = view.querySelector('.call-buttons');
    const key = [phase === 'incoming', speaker, call.canSwitch].join();
    if (row.dataset.key === key) return;
    row.dataset.key = key;
    row.replaceChildren(...phase === 'incoming'
      ? [button('phone', app.tr('Ablehnen'), 'red hang', () => end(true)), button('phone', app.tr('Annehmen'), 'green', accept)]
      : [call.canSwitch ? button('speaker', app.tr('Lautsprecher'), speaker ? 'on' : '', toggleSpeaker) : '',
        button('phone', app.tr('Auflegen'), 'red hang', () => end(true))]);
  }

  return {
    start, handle,
    /** Beendet einen laufenden Anruf mit diesem Kontakt. */
    drop(chat, notify) { if (call?.chat.id === chat.id) end(notify); }
  };
}
