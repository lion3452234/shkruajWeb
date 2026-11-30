// Sprachaufnahme und Zuschneiden des Profilbilds

export const MAX_VOICE_SECONDS = 60;
export const MAX_VOICE_BYTES = 1_050_000;
export const duration = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/**
 * Startet eine Aufnahme als AAC (MP4), damit auch die Android-App sie abspielen kann.
 * finish() liefert { blob, seconds } oder null, wenn kürzer als eine Sekunde.
 */
export async function startRecording() {
  const type = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'].find(t => window.MediaRecorder?.isTypeSupported(t));
  if (!type) throw new Error('unsupported');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const stopStream = () => stream.getTracks().forEach(t => t.stop());
  try {
    const recorder = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 32_000 });
    const chunks = [];
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise(ok => { recorder.onstop = ok; recorder.onerror = ok; });
    recorder.start();
    const started = performance.now();
    const elapsed = () => (performance.now() - started) / 1000;
    let result;
    const end = () => {
      const length = elapsed();
      return result ||= (async () => {
        if (recorder.state !== 'inactive') recorder.stop();
        await stopped;
        stopStream();
        if (length < 1 || !chunks.length) return null;
        return { blob: new Blob(chunks, { type: 'audio/mp4' }), seconds: Math.min(MAX_VOICE_SECONDS, Math.floor(length)) };
      })();
    };
    return { elapsed, finish: end, cancel: () => { end(); } };
  } catch (error) {
    stopStream();
    throw error;
  }
}

const SIZE = 512;

function turned(source) {
  const canvas = document.createElement('canvas');
  canvas.width = source.height;
  canvas.height = source.width;
  const context = canvas.getContext('2d');
  context.translate(0, source.width);
  context.rotate(-Math.PI / 2);
  context.drawImage(source, 0, 0);
  return canvas;
}

async function load(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally { URL.revokeObjectURL(url); }
}

/**
 * Zeigt das Foto mit quadratischem Rahmen. Liefert das zugeschnittene JPEG (512 px)
 * oder null bei Abbruch. labels: { title, cancel, rotate, done }
 */
export async function cropPicture(file, labels) {
  let picture = await load(file);
  return new Promise(resolve => {
    const element = (tag, cls, text) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text) node.textContent = text;
      if (tag === 'button') node.type = 'button';
      return node;
    };
    const screen = element('dialog', 'crop');
    const stage = element('div', 'crop-stage');
    const canvas = element('canvas');
    const bar = element('div', 'crop-bar');
    const cancel = element('button', '', labels.cancel);
    const rotate = element('button', 'rotate', '⟲');
    rotate.setAttribute('aria-label', labels.rotate);
    const done = element('button', '', labels.done);
    stage.append(canvas);
    bar.append(cancel, rotate, done);
    screen.append(element('h2', '', labels.title), stage, bar);
    document.body.append(screen);
    screen.showModal();

    let crop, view, drag;
    const reset = () => {
      const side = Math.min(picture.width, picture.height);
      crop = { x: (picture.width - side) / 2, y: (picture.height - side) / 2, side };
    };
    function draw() {
      const ratio = window.devicePixelRatio || 1;
      const width = stage.clientWidth, height = stage.clientHeight;
      canvas.width = width * ratio;
      canvas.height = height * ratio;
      const context = canvas.getContext('2d');
      context.scale(ratio, ratio);
      // Rand lassen, damit die Ecken gut zu greifen sind
      const scale = Math.min((width - 24) / picture.width, (height - 24) / picture.height);
      view = { scale, x: (width - picture.width * scale) / 2, y: (height - picture.height * scale) / 2 };
      const w = picture.width * scale, hgt = picture.height * scale;
      context.drawImage(picture, view.x, view.y, w, hgt);
      const left = view.x + crop.x * scale, top = view.y + crop.y * scale, side = crop.side * scale;
      context.fillStyle = '#0009';
      context.beginPath();
      context.rect(view.x, view.y, w, hgt);
      context.rect(left, top, side, side);
      context.fill('evenodd');
      context.strokeStyle = '#fff8';
      context.lineWidth = 1;
      context.strokeRect(left, top, side, side);
      context.beginPath();
      for (const i of [1, 2]) {
        context.moveTo(left + side * i / 3, top); context.lineTo(left + side * i / 3, top + side);
        context.moveTo(left, top + side * i / 3); context.lineTo(left + side, top + side * i / 3);
      }
      context.stroke();
      context.strokeStyle = '#fff';
      context.lineWidth = 4;
      const length = Math.min(24, side / 3);
      context.beginPath();
      for (const [x, sx] of [[left, 1], [left + side, -1]]) for (const [y, sy] of [[top, 1], [top + side, -1]]) {
        context.moveTo(x + sx * length, y); context.lineTo(x, y); context.lineTo(x, y + sy * length);
      }
      context.stroke();
    }
    const clamp = (v, low, high) => Math.min(high, Math.max(low, v));
    canvas.addEventListener('pointerdown', e => {
      const box = canvas.getBoundingClientRect();
      const px = (e.clientX - box.left - view.x) / view.scale, py = (e.clientY - box.top - view.y) / view.scale;
      const reach = 36 / view.scale;
      const middle = Math.abs(px - crop.x - crop.side / 2) < crop.side / 5 && Math.abs(py - crop.y - crop.side / 2) < crop.side / 5;
      let mode = null;
      if (!middle) for (const [x, toLeft] of [[crop.x, true], [crop.x + crop.side, false]])
        for (const [y, toTop] of [[crop.y, true], [crop.y + crop.side, false]])
          if (!mode && Math.abs(px - x) < reach && Math.abs(py - y) < reach) mode = { toLeft, toTop };
      if (!mode && px >= crop.x && px <= crop.x + crop.side && py >= crop.y && py <= crop.y + crop.side) mode = 'move';
      if (!mode) return;
      drag = { mode, x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = (e.clientX - drag.x) / view.scale, dy = (e.clientY - drag.y) / view.scale;
      drag.x = e.clientX;
      drag.y = e.clientY;
      if (drag.mode === 'move') {
        crop.x = clamp(crop.x + dx, 0, picture.width - crop.side);
        crop.y = clamp(crop.y + dy, 0, picture.height - crop.side);
      } else {
        // Die gegenüberliegende Ecke bleibt stehen
        const { toLeft, toTop } = drag.mode;
        const fixedX = toLeft ? crop.x + crop.side : crop.x;
        const fixedY = toTop ? crop.y + crop.side : crop.y;
        const change = ((toLeft ? -dx : dx) + (toTop ? -dy : dy)) / 2;
        const largest = Math.min(toLeft ? fixedX : picture.width - fixedX, toTop ? fixedY : picture.height - fixedY);
        const side = clamp(crop.side + change, Math.min(96, largest), largest);
        crop = { x: toLeft ? fixedX - side : fixedX, y: toTop ? fixedY - side : fixedY, side };
      }
      draw();
    });
    for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, () => drag = null);

    const observer = new ResizeObserver(draw);
    const close = result => {
      observer.disconnect();
      screen.close();
      screen.remove();
      resolve(result);
    };
    screen.addEventListener('cancel', e => { e.preventDefault(); close(null); });
    cancel.onclick = () => close(null);
    rotate.onclick = () => { picture = turned(picture); reset(); draw(); };
    done.onclick = () => {
      const out = document.createElement('canvas');
      out.width = out.height = SIZE;
      out.getContext('2d').drawImage(picture, crop.x, crop.y, crop.side, crop.side, 0, 0, SIZE, SIZE);
      const encode = quality => out.toBlob(blob => {
        if (blob && blob.size > 140_000 && quality > 0.3) encode(quality - 0.15);
        else close(blob);
      }, 'image/jpeg', quality);
      encode(0.85);
    };
    reset();
    observer.observe(stage);
  });
}
