import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { AI_EMOTIONS, GESTURES, parseReply } from '../emotions.js';
import { Message } from '../models/Message.js';
import { getPersonality } from '../models/Personality.js';
import { getSettings } from '../models/Settings.js';
import { runCommand } from './commands.js';
import { isHalloween } from './extras.js';
import { getMood, moodEvent } from './mood.js';
import { extractMemories, memoriesForPrompt, remember } from './memory.js';
import { getFocus } from './focus.js';
import { formatTime } from '../time.js';

let client = null;
function getClient() {
  if (!config.ai.apiKey) {
    throw new Error('Falta ANTHROPIC_API_KEY en el .env');
  }
  if (!client) client = new Anthropic({ apiKey: config.ai.apiKey });
  return client;
}

const EMOTION_INSTRUCTIONS = `
Formato obligatorio: empezá SIEMPRE tu respuesta con tu emoción entre corchetes y después el texto.
Emociones posibles: ${AI_EMOTIONS.join(', ')}.
Ejemplo: [feliz] ¡Qué bueno verte de nuevo!
Podés mover la cabeza: si tiene sentido, agregá después de la emoción un gesto entre corchetes (${GESTURES.join(', ')}).
Usalo para responder sí (asentir) o no (negar), saludar, festejar, encogerte de hombros (hombros) cuando no sabés algo, o abrazo para algo cariñoso. Ejemplo: [feliz] [asentir] ¡Obvio que sí!`;

const TZ = 'America/Argentina/Buenos_Aires';

export function buildSystemPrompt(personality, now = new Date(), { focus = null, futbol = false, animo = '', recuerdos = '' } = {}) {
  const fecha = now.toLocaleString('es-AR', {
    timeZone: TZ,
    dateStyle: 'full',
    timeStyle: 'short',
  });
  let prompt = `${personality.systemPrompt.trim()}\n\nFecha y hora actual: ${fecha}.\n${EMOTION_INSTRUCTIONS}`;
  if (recuerdos) {
    prompt += `\n\nCosas que sabés de tu dueño por charlas anteriores (usalas cuando venga al caso, sin recitarlas):\n${recuerdos}`;
  }
  prompt +=
    '\n\nSi te cuenta algo importante para recordar a futuro (gustos, planes, gente, fechas, cómo le fue en algo), ' +
    'agregá al final de tu respuesta [recordar: el dato en pocas palabras]. No lo uses para cosas triviales.';
  if (animo) {
    prompt += `\n\nCómo te sentís ahora: ${animo}. Que se note un poco en cómo respondés (sin decirlo con números).`;
  }
  if (isHalloween(now.getTime())) {
    prompt +=
      '\n\nHoy es Halloween: estás en modo terror todo el día. Respondé con onda tenebrosa y divertida, ' +
      'alguna risa macabra (jejeje) y referencias a fantasmas, calaveras y películas de terror, sin dejar de ayudar.';
  }
  if (futbol) {
    prompt +=
      "\n\nSos hincha fanático de Newell's Old Boys (la Lepra, de Rosario), igual que tu dueño: conocés su historia " +
      '(el Coloso Marcelo Bielsa, Bielsa, Messi en las inferiores, los campeonatos) y chicaneás a los de Rosario Central (canallas) con buena onda. ' +
      'Sacalo solo cuando venga al caso, no en cada respuesta.';
  }
  if (focus) {
    prompt +=
      `\n\nAhora hay un bloque de foco (pomodoro) hasta las ${formatTime(focus.endsAt, TZ)}. ` +
      'Si te habla de algo que no sea trabajo, retalo con humor en una sola oración y pedile que vuelva a lo suyo; ' +
      'si es por trabajo, ayudalo corto.';
  }
  return prompt;
}

/**
 * Convierte el historial guardado al formato que pide la API:
 * tiene que arrancar con "user" y alternar roles. Une mensajes consecutivos del mismo rol.
 */
export function buildHistory(messages) {
  const out = [];
  for (const m of messages) {
    if (!m.text) continue;
    if (out.length === 0 && m.role !== 'user') continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      last.content += `\n${m.text}`;
    } else {
      out.push({ role: m.role, content: m.text });
    }
  }
  return out;
}


// Este modelo "piensa" antes de contestar y eso suma segundos y gasta los tokens: para charlar con el robot lo apagamos.
// Si la API no acepta el parámetro, se reintenta sin él y se acuerda (CLAUDE_THINKING=on lo deja como viene de fábrica).
let thinkingRejected = false;
function sendThinking() {
  return config.ai.thinking !== 'on' && !thinkingRejected;
}
async function createMessage(params) {
  if (!sendThinking()) return getClient().messages.create(params);
  try {
    return await getClient().messages.create({ ...params, thinking: { type: 'disabled' } });
  } catch (e) {
    if (e?.status === 400 && /thinking/i.test(String(e.message))) {
      console.error('[ia] la API no acepta thinking=disabled, sigo sin ese parámetro:', e.message.slice(0, 160));
      thinkingRejected = true;
      return getClient().messages.create(params);
    }
    throw e;
  }
}

/** Llama al modelo con el historial + el mensaje nuevo. Separado para poder reemplazarlo en tests. */
export async function callModel({ system, messages, maxTokens }) {
  const base = maxTokens || config.ai.maxTokens;
  // Si vuelve vacío (p. ej. se gastaron los tokens antes de escribir texto), se reintenta una vez con más margen
  for (const limit of [base, base * 3]) {
    const t0 = Date.now();
    const response = await createMessage({ model: config.ai.model, max_tokens: limit, system, messages });
    console.log(`[ia] respuesta en ${Date.now() - t0} ms (${response.usage?.output_tokens ?? '?'} tokens, razonamiento ${sendThinking() ? 'apagado' : 'por defecto'})`);
    const text = response.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();
    if (text) return response.stop_reason === 'max_tokens' ? cutAtSentence(text) : text;
    console.error(`[ia] respuesta sin texto (stop_reason=${response.stop_reason}, bloques=${response.content.map((b) => b.type).join(',') || 'ninguno'}, max_tokens=${limit})`);
  }
  throw new Error('El modelo no devolvió texto (mirá los logs: "[ia] respuesta sin texto")');
}

/** Si la respuesta se cortó por el límite de tokens, la deja terminada en la última oración completa. */
export function cutAtSentence(text) {
  const ends = [...text.matchAll(/[.!?…](?=["')\]]*(\s|$))/g)];
  const last = ends.length ? ends[ends.length - 1] : null;
  // si casi no hay oraciones completas, mejor no recortar de más
  if (!last || last.index + 1 < text.length * 0.4) return text;
  return text.slice(0, last.index + 1);
}

// Cuento de terror: respuesta más larga, para leer en voz alta
export function isStoryRequest(text) {
  const t = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return /\b(conta|contame|contanos|narra|narrame|deci|decime|tira|tirame)\b.*\b(cuento|historia|leyenda)\b/.test(t);
}

const STORY_INSTRUCTIONS =
  '\n\nTe pidieron un cuento. Contá un cuento de terror ORIGINAL y corto (entre 120 y 200 palabras), para leer en voz alta: ' +
  'con clima, algo de suspenso y un final que dé un poco de miedo o una vuelta graciosa, sin gore. Usá la emoción asustado o picaro ' +
  'y el gesto taparse. Si no aclaró, que sea de terror.';

/**
 * Conversa con la mascota: arma el contexto (personalidad + últimos mensajes de ese dispositivo),
 * llama a la IA, guarda ambos mensajes y devuelve { text, emotion }.
 */
export async function chat({ deviceId, text, source = 'text' }, deps = {}) {
  const model = deps.callModel || callModel;
  const userText = String(text || '').trim();
  if (!userText) throw new Error('Mensaje vacío');

  // Primero los comandos que no necesitan IA (hora, clima, timers, alarmas…): gratis e instantáneos
  const command = await (deps.runCommand || runCommand)(userText);
  if (command) {
    await Message.insertMany([
      { deviceId, role: 'user', text: userText, source },
      { deviceId, role: 'assistant', text: command.text, emotion: command.emotion, source },
    ]);
    return { ...command, command: true };
  }

  moodEvent('charla');
  const personality = await getPersonality();
  const recent = await Message.find({ deviceId })
    .sort({ createdAt: -1 })
    .limit(config.ai.historyLimit)
    .lean();

  const messages = buildHistory([...recent.reverse(), { role: 'user', text: userText }]);
  const cuento = isStoryRequest(userText);
  let system = buildSystemPrompt(personality, new Date(), { focus: getFocus(), futbol: (await getSettings()).futbol, animo: getMood().descripcion, recuerdos: await memoriesForPrompt().catch(() => '') });
  if (cuento) system += STORY_INSTRUCTIONS;
  const raw = await model({ system, messages, maxTokens: cuento ? 900 : undefined });
  const parsed = parseReply(raw);
  const { emotion, gesture } = parsed;
  const { text: reply, memories } = extractMemories(parsed.text);
  if (memories.length) await remember(memories).catch((e) => console.error('[memoria]', e.message));
  const finalText = reply || '...';

  await Message.insertMany([
    { deviceId, role: 'user', text: userText, source },
    { deviceId, role: 'assistant', text: finalText, emotion, source },
  ]);

  return { text: finalText, emotion, gesture };
}

/**
 * Genera un aviso con la voz y la personalidad del robot (saludo, recordatorio, reacción a un deploy…),
 * sin que sea parte de una conversación. Se guarda en el historial como mensaje del robot en "avisos".
 */
export async function generate(instruction, deps = {}) {
  const model = deps.callModel || callModel;
  const personality = await getPersonality();
  const raw = await model({
    system: buildSystemPrompt(personality),
    messages: [
      {
        role: 'user',
        content: `[Instrucción del sistema, no es un mensaje de la persona] ${instruction} Respondé solo con lo que vas a decir en voz alta.`,
      },
    ],
  });
  const { emotion, gesture, text } = parseReply(raw);
  const finalText = text || '...';
  await Message.create({ deviceId: 'avisos', role: 'assistant', text: finalText, emotion, source: 'text' });
  return { text: finalText, emotion, gesture };
}
