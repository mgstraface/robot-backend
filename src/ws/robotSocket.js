import { WebSocketServer } from 'ws';
import { config } from '../config.js';
import { isEmotion, MOTION_REACTIONS, TOUCH_REACTIONS } from '../emotions.js';
import { appearanceOf, getPersonality } from '../models/Personality.js';
import { getSettings } from '../models/Settings.js';
import { chat } from '../services/ai.js';
import { cocinaAccion, getCocina } from '../services/cocina.js';
import { latestFirmware } from '../services/firmware.js';
import { moodEvent } from '../services/mood.js';
import { cocinaParaRobot, handleMenu } from './robotMenu.js';
import { audioForDevice, sttEnabled, synthesizeAudio, transcribe, ttsEnabled } from '../services/voice.js';

/*
 * Protocolo robot ⇄ servidor (ver README para el detalle):
 *   Robot → servidor (JSON): hello, status, log, listen_start, listen_end, text, touch, motion, menu, ota_status, ping
 *   Robot → servidor (binario): audio PCM 16 kHz / 16 bits / mono entre listen_start y listen_end
 *   Servidor → robot (JSON): welcome, appearance, calibration, servo, servo_stop, test, emotion, action, gesture, transcript, reply, cocina, recetas, talking, ota, display, audio_start, audio_end, error, pong
 *   Servidor → robot (binario): audio entre audio_start y audio_end (MP3, o PCM 16 bits mono según audio_start.format)
 */

const AUDIO_CHUNK_BYTES = 4096;
const MAX_EVENTS = 50;

const devices = new Map(); // deviceId → { ws, connectedAt, lastSeen, busy, audio: Buffer[] , audioBytes }
const events = []; // últimos eventos, para mostrar en el panel

function logEvent(deviceId, type, detail = {}) {
  events.unshift({ at: new Date().toISOString(), deviceId, type, ...detail });
  if (events.length > MAX_EVENTS) events.length = MAX_EVENTS;
}

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

export function listDevices() {
  return [...devices.entries()].map(([deviceId, d]) => ({
    deviceId,
    connectedAt: d.connectedAt,
    lastSeen: d.lastSeen,
    busy: d.busy,
    build: d.build || 0,
    status: d.status || null, // lo que reporta el robot (firmware, uptime, WiFi, sensores…)
  }));
}

/**
 * Ofrece el firmware nuevo a los robots que tengan uno más viejo. Devuelve qué pasó con cada uno.
 * Sin force, no interrumpe a uno que está cocinando.
 */
export async function offerUpdates({ force = false } = {}) {
  // el botón del panel (force) pregunta siempre la última; el chequeo automático usa la guardada
  const last = await latestFirmware(Date.now(), { fresh: force });
  if (!last) return { latest: null, devices: [] };
  const result = [];
  for (const [id, d] of devices) {
    const build = d.build || 0;
    let estado = 'al día';
    if (build < last.build) {
      if (!force && getCocina().activa) estado = 'esperando (está cocinando)';
      else {
        send(d.ws, { type: 'ota', build: last.build, size: last.size });
        logEvent(id, 'ota', { estado: 'ofrecido', de: build, a: last.build });
        estado = 'actualizando';
      }
    }
    result.push({ deviceId: id, build, estado });
  }
  return { latest: last.build, devices: result };
}

export function recentEvents() {
  return events;
}

function targets(deviceId) {
  if (deviceId) {
    const d = devices.get(deviceId);
    return d ? [[deviceId, d]] : [];
  }
  return [...devices.entries()];
}

/** Manda un mensaje a todos los robots conectados. Devuelve a cuántos llegó. */
export function broadcast(payload) {
  for (const [, d] of devices) send(d.ws, payload);
  return devices.size;
}

/** Cambia la cara del robot (o de todos si no se indica deviceId). Devuelve a cuántos llegó. */
export function setEmotion(deviceId, emotion) {
  if (!isEmotion(emotion)) throw new Error(`Emoción inválida: ${emotion}`);
  const list = targets(deviceId);
  for (const [id, d] of list) {
    send(d.ws, { type: 'emotion', emotion });
    logEvent(id, 'emotion', { emotion, from: 'panel' });
  }
  return list.length;
}

/**
 * Manda la respuesta al robot. Con voz: primero llega el audio (en pedazos, el robot lo junta sin
 * reproducirlo) y recién al final van la respuesta con el gesto y la orden de empezar, así el
 * movimiento, el texto y la voz arrancan al mismo tiempo.
 */
async function deliverReply(ws, reply, audio, firmware) {
  const tc = Date.now();
  const a = audio ? await audioForDevice(audio, firmware) : null;
  if (audio) console.log(`[voz] conversión de audio en ${Date.now() - tc} ms`);
  if (!a) return send(ws, reply);
  const { format, data, sampleRate, samples } = a;
  const t0 = Date.now();
  send(ws, { type: 'audio_start', format, sampleRate, bytes: data.length, ...(samples ? { samples } : {}) });
  for (let i = 0; i < data.length; i += AUDIO_CHUNK_BYTES) {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(data.subarray(i, i + AUDIO_CHUNK_BYTES));
  }
  send(ws, reply);
  send(ws, { type: 'audio_end' });
  console.log(`[voz] audio ${format} ${data.length} bytes enviado en ${Date.now() - t0} ms`);
}

/** Le hace decir un texto al robot, con emoción y (si hay voz configurada) audio. */
export async function speak(deviceId, text, emotion = 'neutral', gesture = null) {
  const list = targets(deviceId);
  if (list.length === 0) return 0;
  const audio = ttsEnabled() ? await synthesizeAudio(text).catch(() => null) : null;
  for (const [id, d] of list) {
    logEvent(id, 'reply', { text, emotion, from: 'panel' });
    await deliverReply(d.ws, { type: 'reply', text, emotion, ...(gesture ? { gesture } : {}) }, audio, d.firmware);
  }
  return list.length;
}

/**
 * Audio grabado en el panel (celu/PC): se transcribe igual que el del robot y el robot contesta con su voz.
 * Devuelve el texto entendido, o null si no entendió nada.
 */
export async function hearFromPanel(pcm, rate) {
  const [deviceId, device] = [...devices.entries()][0] || [];
  if (!device) throw new Error('No hay robot conectado');
  const { ws } = device;
  send(ws, { type: 'emotion', emotion: 'pensando' });
  const transcript = await transcribe(pcm, rate);
  console.log(`[oido] panel ${(pcm.length / 2 / rate).toFixed(1)} s, texto: "${transcript}"`);
  send(ws, { type: 'transcript', text: transcript });
  logEvent(deviceId, 'transcript', { text: transcript, from: 'panel' });
  if (!transcript) {
    send(ws, { type: 'emotion', emotion: 'curioso' });
    return null;
  }
  await respond(deviceId, device, transcript, 'voice');
  return transcript;
}

async function respond(deviceId, device, userText, source) {
  const { ws } = device;
  device.busy = true;
  try {
    send(ws, { type: 'emotion', emotion: 'pensando' });
    const { text, emotion, gesture } = await chat({ deviceId, text: userText, source });
    logEvent(deviceId, 'reply', { text, emotion, gesture });
    const tt = Date.now();
    const audio = ttsEnabled() ? await synthesizeAudio(text).catch((e) => (console.error('[voz]', e.message), null)) : null;
    if (audio) console.log(`[voz] síntesis en ${Date.now() - tt} ms`);
    await deliverReply(ws, { type: 'reply', text, emotion, ...(gesture ? { gesture } : {}) }, audio, device.firmware);
  } finally {
    device.busy = false;
  }
}

async function handleJson(deviceId, device, msg) {
  const { ws } = device;
  switch (msg.type) {
    case 'hello':
      device.build = Number(msg.build) || 0;
      device.firmware = String(msg.firmware || '');
      logEvent(deviceId, 'hello', { firmware: msg.firmware, build: device.build });
      // recién conectado: si hay firmware nuevo, que se actualice (salvo que esté cocinando)
      setTimeout(() => offerUpdates().catch((e) => console.error('[ota]', e.message)), 5000);
      return;

    case 'ota_status':
      logEvent(deviceId, 'ota', { estado: String(msg.estado || ''), detalle: String(msg.detalle || '').slice(0, 200) });
      return;

    case 'status':
      // diagnóstico: el robot reporta su estado cada tanto
      device.status = { ...msg, type: undefined, at: new Date().toISOString() };
      return;

    case 'log':
      logEvent(deviceId, 'log', { message: String(msg.message || '').slice(0, 200) });
      return;

    case 'ping':
      send(ws, { type: 'pong' });
      return;

    case 'listen_start':
      device.audio = [];
      device.audioBytes = 0;
      device.inputRate = Number(msg.rate) > 0 ? Math.min(Number(msg.rate), 48000) : config.voice.inputSampleRate;
      device.listening = true;
      send(ws, { type: 'emotion', emotion: 'escuchando' });
      return;

    case 'listen_end': {
      device.listening = false;
      const pcm = Buffer.concat(device.audio || []);
      device.audio = [];
      device.audioBytes = 0;
      const rate = device.inputRate || config.voice.inputSampleRate;
      if (pcm.length < rate * 2 * 0.3) {
        // menos de 0,3 s: probablemente un toque sin querer
        send(ws, { type: 'emotion', emotion: 'neutral' });
        return;
      }
      if (config.voice.micEcho) {
        // prueba del micrófono: se lo devolvemos para que lo escuche (subido de volumen para que se note)
        let peak = 1;
        for (let i = 0; i + 1 < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
        const k = Math.min(8, 26000 / peak);
        const loud = Buffer.alloc(pcm.length);
        for (let i = 0; i + 1 < pcm.length; i += 2) loud.writeInt16LE(Math.round(Math.max(-32768, Math.min(32767, pcm.readInt16LE(i) * k))), i);
        console.log(`[oido] eco: ${(pcm.length / 2 / rate).toFixed(1)} s, pico ${peak}, subido x${k.toFixed(1)}`);
        send(ws, { type: 'audio_start', format: 'pcm', sampleRate: rate, bytes: loud.length });
        for (let i = 0; i < loud.length; i += AUDIO_CHUNK_BYTES) ws.send(loud.subarray(i, i + AUDIO_CHUNK_BYTES));
        send(ws, { type: 'audio_end' });
        return;
      }
      send(ws, { type: 'emotion', emotion: 'pensando' });
      const transcript = await transcribe(pcm, rate);
      let sum = 0;
      for (let i = 0; i + 1 < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
      const rms = Math.round(Math.sqrt(sum / (pcm.length / 2)));
      console.log(`[oido] ${(pcm.length / 2 / rate).toFixed(1)} s, nivel ${rms}, texto: "${transcript}"`);
      send(ws, { type: 'transcript', text: transcript });
      logEvent(deviceId, 'transcript', { text: transcript });
      if (!transcript) {
        send(ws, { type: 'emotion', emotion: 'curioso' });
        return;
      }
      await respond(deviceId, device, transcript, 'voice');
      return;
    }

    case 'text': {
      const text = String(msg.text || '').trim();
      if (!text) return;
      logEvent(deviceId, 'text', { text });
      await respond(deviceId, device, text, 'text');
      return;
    }

    case 'touch': {
      const zone = String(msg.zone || 'cabeza');
      // cocinando: cabeza = paso siguiente, panza = paso anterior (manos sucias, toque rápido)
      if (getCocina().activa && (zone === 'cabeza' || zone === 'panza')) {
        logEvent(deviceId, 'touch', { zone, cocina: zone === 'cabeza' ? 'siguiente' : 'anterior' });
        await cocinaAccion(zone === 'cabeza' ? 'siguiente' : 'anterior');
        broadcast(cocinaParaRobot());
        return;
      }
      const emotion = TOUCH_REACTIONS[zone] || 'feliz';
      send(ws, { type: 'emotion', emotion });
      logEvent(deviceId, 'touch', { zone, emotion });
      moodEvent(zone === 'cabeza' ? 'mimo' : 'tocar');
      return;
    }

    case 'menu':
      await handleMenu(msg, (payload) => send(ws, payload), broadcast);
      return;

    case 'motion': {
      // El robot ya reacciona solo; acá se registra y se le confirma la cara
      const event = String(msg.event || '');
      const emotion = MOTION_REACTIONS[event];
      if (!emotion) return;
      send(ws, { type: 'emotion', emotion });
      logEvent(deviceId, 'motion', { event, emotion });
      if (event === 'sacudir') moodEvent('sacudir');
      return;
    }

    default:
      send(ws, { type: 'error', message: `Tipo de mensaje desconocido: ${msg.type}` });
  }
}

function handleBinary(device, data) {
  if (!device.listening) return;
  const maxBytes = config.voice.inputSampleRate * 2 * config.voice.maxListenSeconds;
  if (device.audioBytes + data.length > maxBytes) return; // se corta en el máximo permitido
  device.audio.push(Buffer.from(data));
  device.audioBytes += data.length;
}

/** Engancha el WebSocket del robot al servidor HTTP en /ws/robot?deviceId=...&token=... */
export function attachRobotSocket(server) {
  // cada media hora se fija si hay firmware nuevo
  setInterval(() => offerUpdates().catch((e) => console.error('[ota]', e.message)), 30 * 60_000).unref?.();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws/robot') {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get('token') || req.headers['x-device-token'];
    const deviceId = (url.searchParams.get('deviceId') || 'robot-1').slice(0, 64);
    if (token !== config.deviceToken) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, deviceId));
  });

  function onConnection(ws, deviceId) {
    const previous = devices.get(deviceId);
    if (previous) previous.ws.close(4000, 'Reemplazado por una conexión nueva');

    const device = { ws, connectedAt: new Date().toISOString(), lastSeen: new Date().toISOString(), busy: false, audio: [], audioBytes: 0, listening: false };
    devices.set(deviceId, device);
    logEvent(deviceId, 'connected');
    send(ws, { type: 'welcome', deviceId, voice: ttsEnabled(), listen: sttEnabled(), inputSampleRate: config.voice.inputSampleRate });
    getSettings()
      .then((s) => {
        send(ws, { type: 'calibration', servos: s.servos });
        send(ws, { type: 'display', girada: Boolean(s.pantallaGirada) });
        send(ws, { type: 'volume', volume: s.volumen });
      })
      .catch(() => {});
    send(ws, cocinaParaRobot());
    getPersonality()
      .then((p) => send(ws, { type: 'appearance', ...appearanceOf(p) }))
      .catch((err) => console.error('[robot] no se pudo mandar la apariencia:', err.message));

    ws.on('message', async (data, isBinary) => {
      device.lastSeen = new Date().toISOString();
      if (isBinary) {
        handleBinary(device, data);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        send(ws, { type: 'error', message: 'JSON inválido' });
        return;
      }
      try {
        await handleJson(deviceId, device, msg);
      } catch (err) {
        console.error(`[robot ${deviceId}]`, err);
        logEvent(deviceId, 'error', { message: err.message });
        send(ws, { type: 'error', message: err.message });
        send(ws, { type: 'emotion', emotion: 'triste' });
      }
    });

    ws.on('close', () => {
      if (devices.get(deviceId)?.ws === ws) {
        devices.delete(deviceId);
        logEvent(deviceId, 'disconnected');
      }
    });
  }

  // Detecta conexiones muertas (el robot se quedó sin WiFi, se apagó, etc.)
  const interval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 30000);
  wss.on('connection', (ws, deviceId) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    onConnection(ws, deviceId);
  });
  wss.on('close', () => clearInterval(interval));

  return wss;
}
