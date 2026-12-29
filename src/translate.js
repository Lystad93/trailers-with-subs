// Translates subtitles to Norwegian Bokmål ourselves, with Gemini or a LibreTranslate server.
// YouTube's own translations ("tlang") are rate limited hard for servers; the original-language
// track is an ordinary request.
import { env, log } from './env.js';

export class TranslateError extends Error {
  constructor(message, transient = false, status = 0) {
    super(message);
    this.transient = transient;
    this.status = status;
  }
}

// used: the models that did the work, when that is known; otherwise the configured one is named.
export function translatorName(used) {
  if (env.geminiKey) return `Gemini (${used?.size ? [...used].join(', ') : env.geminiModel})`;
  if (env.libreUrl) return 'LibreTranslate';
  return null;
}

const SENTENCE_END = /[.!?…:;"”»)\]]$/;

// Auto-generated captions come in fragments; translating whole sentences reads far better.
export function mergeForTranslation(cues, { maxChars = 90, maxMs = 7000 } = {}) {
  const out = [];
  for (const cue of cues) {
    const text = cue.lines.join(' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const last = out[out.length - 1];
    const joinable =
      last &&
      !SENTENCE_END.test(last.text) &&
      cue.start - last.end < 1500 &&
      cue.end - last.start <= maxMs &&
      last.text.length + 1 + text.length <= maxChars;
    if (joinable) {
      last.text += ` ${text}`;
      last.end = cue.end;
    } else {
      out.push({ start: cue.start, end: cue.end, text });
    }
  }
  return out;
}

// Breaks a subtitle into at most two balanced lines.
export function wrapText(text, width = 42) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= width) return [clean];
  const words = clean.split(' ');
  let best = null;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const score = Math.max(a.length, b.length);
    if (!best || score < best.score) best = { score, lines: [a, b] };
  }
  return best ? best.lines : [clean];
}

async function postJson(url, body, headers, fetchImpl, timeoutMs = 60000, signal = null) {
  const timeout = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
  } catch (err) {
    const timedOut = err.name === 'TimeoutError' || /timeout|aborted/i.test(err.message);
    const failure = new TranslateError(timedOut ? `no answer within ${Math.round(timeoutMs / 1000)}s` : `translation request failed: ${err.message}`, true);
    failure.timedOut = timedOut;
    throw failure;
  }
  if (!res.ok) {
    const transient = res.status === 429 || res.status >= 500;
    let detail = '';
    try {
      detail = (await res.json())?.error?.message || '';
    } catch {
      /* no body */
    }
    const reason = res.status === 403 || res.status === 401 ? 'translation key rejected' : `HTTP ${res.status}`;
    throw new TranslateError(`translation failed: ${reason}${detail ? ` (${detail.slice(0, 200)})` : ''}`, transient, res.status);
  }
  return res.json();
}

const GEMINI_INSTRUCTIONS = [
  'You translate film and TV trailer subtitles into Norwegian Bokmål (nb).',
  'You get a JSON array of subtitle lines in order. Return a JSON array with exactly the same number of strings,',
  'each the translation of the line at the same position. Never merge, split, drop or reorder lines.',
  'Write natural, idiomatic Bokmål as a professional subtitler would: short, readable, no explanations.',
  'Keep names, titles and brands as they are unless they have an established Norwegian form.',
  'If a line is already Norwegian, or is only a sound or music cue, return it unchanged.',
].join(' ');

// "Thinking" makes a subtitle translation take 20 seconds instead of two, so ask for as little
// as the model allows. Which setting a model takes differs: Gemini 3 and later want a level, 2.5
// wants a budget, and some refuse both with HTTP 400. Gemini 3.8 Flash refuses "minimal" and seems to let a
// budget of 0 pass without stopping its thinking, so "low" is asked for before that. What a model
// accepts or refuses is remembered, also when the request itself then fails (overloaded, too slow).
const THINKING = [
  { name: 'minimal', config: { thinkingLevel: 'minimal' } },
  { name: 'low', config: { thinkingLevel: 'low' } },
  { name: 'off', config: { thinkingBudget: 0 } },
  { name: 'model default', config: null },
];
const thinkingFor = new Map(); // model → index into THINKING
// These are known to refuse "minimal", so asking would only cost time.
const firstThinking = (model) => (/^gemini-(?:flash-latest|pro-latest|3\.[89]|[4-9])/.test(model) ? 1 : 0);

async function geminiRequest(model, body, fetchImpl, timeoutMs, signal) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const headers = { 'x-goog-api-key': env.geminiKey };
  for (let i = thinkingFor.get(model) ?? firstThinking(model); ; i++) {
    const { config } = THINKING[i];
    const request = config ? { ...body, generationConfig: { ...body.generationConfig, thinkingConfig: config } } : body;
    try {
      const data = await postJson(url, request, headers, fetchImpl, timeoutMs, signal);
      thinkingFor.set(model, i);
      return { data, thinking: THINKING[i].name };
    } catch (err) {
      if (err.status !== 400 || i === THINKING.length - 1 || /api key|location/i.test(err.message)) throw err;
      // Only a refusal that names thinking says something about the model rather than this request.
      if (/thinking/i.test(err.message)) thinkingFor.set(model, i + 1);
      log.debug(`Gemini (${model}) refused thinking "${THINKING[i].name}": ${err.message}`);
    }
  }
}

// One model, one batch. A model sometimes returns the wrong number of lines: ask once more.
async function geminiWith(model, texts, body, fetchImpl, timeoutMs, signal) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    const { data, thinking } = await geminiRequest(model, body, fetchImpl, timeoutMs, signal);
    const candidate = data?.candidates?.[0];
    const text = (candidate?.content?.parts || []).map((p) => p.text || '').join('');
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (Array.isArray(parsed) && parsed.length === texts.length && parsed.every((t) => typeof t === 'string')) {
      const thoughts = data?.usageMetadata?.thoughtsTokenCount;
      log.info(`Gemini (${model}) translated ${texts.length} lines in ${((Date.now() - started) / 1000).toFixed(1)}s (thinking: ${thinking}${thoughts ? `, ${thoughts} thinking tokens` : ''})`);
      return parsed;
    }
    if (attempt === 2) {
      const why = candidate?.finishReason && candidate.finishReason !== 'STOP' ? ` (finish reason ${candidate.finishReason})` : '';
      const failure = new TranslateError(`Gemini did not return ${texts.length} translated lines${why}`);
      failure.badReply = true;
      throw failure;
    }
  }
  return null;
}

// The models are asked in order. One that is overloaded, too slow or unknown is skipped for a
// while, so the next trailer goes straight to a model that answers.
const resting = new Map(); // model → until

// fast: someone is waiting, so the lighter models go first.
const fastModels = () => env.geminiFastModel.split(',').map((m) => m.trim()).filter(Boolean);
function geminiModels(fast) {
  const all = [...(fast ? fastModels() : []), env.geminiModel, ...env.geminiFallbackModel.split(',')].map((m) => m.trim()).filter(Boolean);
  const models = [...new Set(all)];
  const now = Date.now();
  const awake = models.filter((m) => !(resting.get(m) > now));
  // Everything resting: try them anyway, the one due back first.
  return awake.length ? awake : models.sort((x, y) => resting.get(x) - resting.get(y));
}

// Slow or unknown models are left alone for hours, overloaded ones for a few minutes.
function rest(model, err) {
  resting.set(model, Date.now() + (err.timedOut || err.status === 404 ? 6 * 60 * 60 * 1000 : 3 * 60 * 1000));
}

// Someone is waiting: ask the first `together` models at once, the next one too when no answer has
// come within geminiHedgeMs or one failed, and so on. The first good answer is used and the others are dropped.
function firstAnswer(models, together, ask, failed) {
  return new Promise((resolve, reject) => {
    const dropped = new AbortController();
    let next = 0;
    let running = 0;
    let over = false;
    let timer;
    const end = (settle, value) => {
      over = true;
      clearTimeout(timer);
      settle(value);
      dropped.abort();
    };
    const start = () => {
      clearTimeout(timer);
      const model = models[next++];
      running++;
      ask(model, dropped.signal).then(
        (lines) => !over && end(resolve, { model, lines }),
        (err) => {
          running--;
          if (over) return;
          if (!moveOn(err) && !err.badReply) return end(reject, err);
          failed(model, err);
          if (next < models.length) start();
          else if (!running) end(reject, err);
        }
      );
      if (next < models.length) timer = setTimeout(start, env.geminiHedgeMs);
    };
    do start();
    while (next < Math.min(together, models.length));
  });
}

const moveOn = (err) => err.timedOut || err.status === 404 || err.status === 429 || err.status >= 500;

async function gemini(texts, fetchImpl, context, { patient = false, models: used } = {}) {
  const prompt = (context ? `Trailer: ${context}\n` : '') + `Lines (${texts.length}):\n${JSON.stringify(texts)}`;
  const body = {
    systemInstruction: { parts: [{ text: GEMINI_INSTRUCTIONS }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: { type: 'ARRAY', items: { type: 'STRING' } },
    },
  };
  let lastError;
  const confused = new Set(); // models that cannot get these lines right; another one may
  let patience = 1;
  // Two rounds: "overloaded" is often over a few seconds later.
  for (let round = 1; round <= 2; round++) {
    const models = geminiModels(!patient).filter((m) => !confused.has(m));
    if (!models.length) break;
    if (!patient) {
      try {
        const { model, lines } = await firstAnswer(
          models,
          models.filter((m) => fastModels().includes(m)).length,
          (m, signal) => geminiWith(m, texts, body, fetchImpl, env.geminiTimeoutMs, signal),
          (m, err) => {
            if (err.badReply) confused.add(m);
            else rest(m, err);
            log.warn(`Gemini (${m}): ${err.message}`);
          }
        );
        used?.add(model);
        return lines;
      } catch (err) {
        if (!moveOn(err) && !err.badReply) throw err;
        lastError = err;
      }
      if (round === 1) await new Promise((r) => setTimeout(r, env.geminiRetryMs));
      continue;
    }
    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      try {
        const translated = await geminiWith(model, texts, body, fetchImpl, env.geminiTimeoutMs * (i === 0 ? 1 : 2));
        used?.add(model);
        return translated;
      } catch (err) {
        if (!moveOn(err) && !err.badReply) throw err;
        // Nobody is waiting: give the best model a second chance before a lesser one takes over.
        if (err.status >= 500 && model === env.geminiModel && patience-- > 0) {
          log.info(`Gemini (${model}): ${err.message}; asking it once more`);
          await new Promise((r) => setTimeout(r, env.geminiRetryMs));
          i--;
          continue;
        }
        lastError = err;
        if (err.badReply) confused.add(model);
        else rest(model, err);
        const next = models[i + 1] || (round === 1 ? 'one more round' : null);
        log.warn(`Gemini (${model}): ${err.message}${next ? `; trying ${next}` : ''}`);
      }
    }
    if (round === 1) await new Promise((r) => setTimeout(r, env.geminiRetryMs));
  }
  throw lastError;
}

export function resetGeminiForTests() {
  resting.clear();
  thinkingFor.clear();
}

async function libre(texts, fetchImpl) {
  const body = { q: texts, source: 'auto', target: 'nb', format: 'text' };
  if (env.libreKey) body.api_key = env.libreKey;
  const data = await postJson(`${env.libreUrl.replace(/\/+$/, '')}/translate`, body, {}, fetchImpl);
  const out = data.translatedText;
  return Array.isArray(out) ? out : [out];
}

// run.patient: nobody is waiting for the result. run.models: a Set that gets the models used.
export async function translateTexts(texts, fetchImpl = fetch, context = '', run = {}) {
  const engine = env.geminiKey ? gemini : env.libreUrl ? libre : null;
  if (!engine) throw new TranslateError('no translator configured');
  // A trailer is a few dozen lines: one request for Gemini keeps the whole context together.
  const size = engine === gemini ? 150 : 50;
  const out = [];
  for (let i = 0; i < texts.length; i += size) {
    const batch = texts.slice(i, i + size);
    const translated = await engine(batch, fetchImpl, context, run);
    if (translated.length !== batch.length) throw new TranslateError('translator returned the wrong number of lines');
    out.push(...translated);
  }
  return out;
}

// Cues in any language → Norwegian cues, ready for cuesToSrt.
// run.keepTimes: the cues are whole sentences already and their times are to stay as they are.
export async function translateCues(cues, fetchImpl = fetch, context = '', run = {}) {
  const merged = run.keepTimes ? cues.map((c) => ({ start: c.start, end: c.end, text: c.lines.join(' ') })) : mergeForTranslation(cues);
  if (!merged.length) return [];
  const translated = await translateTexts(merged.map((c) => c.text), fetchImpl, context, run);
  return merged.map((c, i) => ({ start: c.start, end: c.end, lines: wrapText(translated[i] || c.text) }));
}
