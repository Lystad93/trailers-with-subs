import test from 'node:test';
import assert from 'node:assert/strict';

process.env.GEMINI_API_KEY = 'test-key';
process.env.LOG_LEVEL = 'error';
process.env.GEMINI_MODEL = 'gemini-test';
process.env.GEMINI_RETRY_MS = '10';
const { translateTexts, translateCues, mergeForTranslation, wrapText, translatorName, TranslateError, resetGeminiForTests } = await import('../src/translate.js');
const { env } = await import('../src/env.js');
const { subtitlePlan } = await import('../src/youtube.js');

// A stand-in for Gemini's generateContent endpoint.
function fakeGemini(answer) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const lines = JSON.parse(body.contents[0].parts[0].text.split('\n').slice(-1)[0]);
    calls.push({ url: String(url), headers: opts.headers, body, lines });
    return answer(lines, calls.length);
  };
  return { fetchImpl, calls };
}
const reply = (value) => ({
  ok: true,
  status: 200,
  json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] }, finishReason: 'STOP' }] }),
});

test('Gemini gets the lines as JSON and must answer with a JSON array of the same length', async () => {
  assert.equal(translatorName(), 'Gemini (gemini-test)');
  const { fetchImpl, calls } = fakeGemini((lines) => reply(lines.map((l) => `NO:${l}`)));
  const out = await translateTexts(['Hello.', 'Run!'], fetchImpl, 'Dune: Part Two | Official Trailer');
  assert.deepEqual(out, ['NO:Hello.', 'NO:Run!']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
  assert.equal(calls[0].headers['x-goog-api-key'], 'test-key');
  assert.equal(calls[0].body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(calls[0].body.generationConfig.responseSchema, { type: 'ARRAY', items: { type: 'STRING' } });
  assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
  assert.match(calls[0].body.systemInstruction.parts[0].text, /Norwegian Bokmål/);
  assert.match(calls[0].body.contents[0].parts[0].text, /^Trailer: Dune: Part Two/);
});

test('thinking is turned down with the setting the model accepts, which is then remembered', async () => {
  // A Gemini 2.5 model: refuses a thinking level, takes a budget of 0.
  const { fetchImpl, calls } = fakeGemini((lines, n) => {
    const config = calls[n - 1].body.generationConfig.thinkingConfig;
    if (config?.thinkingLevel) return { ok: false, status: 400, json: async () => ({ error: { message: 'Thinking level is not supported for this model.' } }) };
    return reply(lines.map((l) => `NO:${l}`));
  });
  assert.deepEqual(await translateTexts(['a'], fetchImpl), ['NO:a']);
  assert.deepEqual(calls.map((c) => c.body.generationConfig.thinkingConfig), [{ thinkingLevel: 'minimal' }, { thinkingLevel: 'low' }, { thinkingBudget: 0 }]);
  await translateTexts(['b'], fetchImpl);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3].body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
});

test('a reply with the wrong number of lines is asked again, then given up on', async () => {
  const flaky = fakeGemini((lines, n) => reply(n === 1 ? ['only one'] : lines.map((l) => `NO:${l}`)));
  assert.deepEqual(await translateTexts(['a', 'b'], flaky.fetchImpl), ['NO:a', 'NO:b']);
  assert.equal(flaky.calls.length, 2);

  const broken = fakeGemini(() => reply('not an array'));
  await assert.rejects(translateTexts(['a', 'b'], broken.fetchImpl), /did not return 2 translated lines/);
});

test('a model that cannot get the number of lines right hands over to the next', async () => {
  resetGeminiForTests();
  const asked = [];
  const fetchImpl = async (url, opts) => {
    asked.push(/models\/([^:]+):/.exec(String(url))[1]);
    return reply(asked.at(-1) === 'gemini-test' ? ['one'] : ['x', 'y']);
  };
  assert.deepEqual(await translateTexts(['a', 'b'], fetchImpl), ['x', 'y']);
  assert.deepEqual(asked, ['gemini-test', 'gemini-test', 'gemini-3.6-flash']);
  // It is not set aside: other trailers may go well.
  await translateTexts(['a'], fetchImpl);
  assert.equal(asked.at(-1), 'gemini-test');
});

test('rate limits are temporary, a bad key is not', async () => {
  resetGeminiForTests();
  const busy = fakeGemini(() => ({ ok: false, status: 429, json: async () => ({ error: { message: 'Resource has been exhausted' } }) }));
  await assert.rejects(translateTexts(['a'], busy.fetchImpl), (e) => e instanceof TranslateError && e.transient && /exhausted/.test(e.message));
  const bad = fakeGemini(() => ({ ok: false, status: 400, json: async () => ({ error: { message: 'API key not valid' } }) }));
  await assert.rejects(translateTexts(['a'], bad.fetchImpl), (e) => !e.transient && /API key not valid/.test(e.message));
});

test('when the main model does not answer in time, the lighter model is used, and kept for a while', async () => {
  resetGeminiForTests();
  const models = [];
  const fetchImpl = async (url, opts) => {
    const model = /models\/([^:]+):/.exec(String(url))[1];
    models.push(model);
    if (model === 'gemini-test') {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    const lines = JSON.parse(JSON.parse(opts.body).contents[0].parts[0].text.split('\n').slice(-1)[0]);
    return reply(lines.map((l) => `NO:${l}`));
  };
  assert.deepEqual(await translateTexts(['a'], fetchImpl), ['NO:a']);
  assert.deepEqual(await translateTexts(['b'], fetchImpl), ['NO:b']);
  assert.deepEqual([...new Set(models)], ['gemini-test', 'gemini-3.6-flash']);
  assert.equal(models.filter((m) => m === 'gemini-test').length, 1, 'the slow model is not asked again');
});

test('overloaded models are passed over, and asked again a little later when all are', async () => {
  resetGeminiForTests();
  const asked = [];
  let busy = new Set(['gemini-test', 'gemini-3.6-flash']);
  const fetchImpl = async (url, opts) => {
    const model = /models\/([^:]+):/.exec(String(url))[1];
    asked.push(model);
    if (busy === 'all' ? asked.length <= 4 : busy.has(model)) return { ok: false, status: 503, json: async () => ({ error: { message: 'The model is overloaded' } }) };
    const lines = JSON.parse(JSON.parse(opts.body).contents[0].parts[0].text.split('\n').slice(-1)[0]);
    return reply(lines.map((l) => `NO:${l}`));
  };
  assert.deepEqual(await translateTexts(['a'], fetchImpl), ['NO:a']);
  assert.deepEqual(asked, ['gemini-test', 'gemini-3.6-flash', 'gemini-flash-lite-latest']);
  // The overloaded ones rest for a few minutes.
  asked.length = 0;
  assert.deepEqual(await translateTexts(['b'], fetchImpl), ['NO:b']);
  assert.deepEqual(asked, ['gemini-flash-lite-latest']);

  // Every model overloaded: a second round, a moment later, gets through.
  resetGeminiForTests();
  asked.length = 0;
  busy = 'all';
  assert.deepEqual(await translateTexts(['c'], fetchImpl), ['NO:c']);
  assert.equal(asked.length, 5);
  resetGeminiForTests();
});

test('a refused thinking setting is remembered even when the model is overloaded', async () => {
  resetGeminiForTests();
  const levels = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (!String(url).includes('gemini-test:')) return reply(['x']);
    const config = body.generationConfig.thinkingConfig;
    levels.push(config);
    if (config?.thinkingLevel === 'minimal') return { ok: false, status: 400, json: async () => ({ error: { message: 'Thinking level MINIMAL is not supported for this model.' } }) };
    return { ok: false, status: 503, json: async () => ({ error: { message: 'overloaded' } }) };
  };
  // Patient: the main model is asked again after a 503, without the refused setting.
  const run = { patient: true, models: new Set() };
  assert.deepEqual(await translateTexts(['a'], fetchImpl, '', run), ['x']);
  assert.deepEqual(levels, [{ thinkingLevel: 'minimal' }, { thinkingLevel: 'low' }, { thinkingLevel: 'low' }]);
  assert.equal(translatorName(run.models), 'Gemini (gemini-3.6-flash)');
  resetGeminiForTests();
});

test('a rejected key is reported at once and says nothing about thinking', async () => {
  resetGeminiForTests();
  const bad = fakeGemini(() => ({ ok: false, status: 400, json: async () => ({ error: { message: 'API key not valid' } }) }));
  await assert.rejects(translateTexts(['a'], bad.fetchImpl), /API key not valid/);
  assert.equal(bad.calls.length, 1);
  const ok = fakeGemini(() => reply(['x']));
  await translateTexts(['a'], ok.fetchImpl);
  assert.deepEqual(ok.calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
});

test('auto-caption fragments are merged into sentences before translating', () => {
  const cue = (start, end, text) => ({ start, end, lines: [text] });
  const merged = mergeForTranslation([
    cue(0, 1000, 'in a world'),
    cue(1000, 2000, 'where nothing is'),
    cue(2000, 3000, 'what it seems.'),
    cue(3500, 5000, 'One man'),
    cue(9000, 10000, 'stands alone'),
  ]);
  assert.deepEqual(merged.map((c) => [c.start, c.end, c.text]), [
    [0, 3000, 'in a world where nothing is what it seems.'],
    [3500, 5000, 'One man'],
    [9000, 10000, 'stands alone'],
  ]);
});

test('long lines are split into two balanced lines', () => {
  assert.deepEqual(wrapText('Kort linje'), ['Kort linje']);
  const lines = wrapText('I en verden der ingenting er som det ser ut, står én mann alene mot alle');
  assert.equal(lines.length, 2);
  assert.ok(Math.abs(lines[0].length - lines[1].length) < 12);
});

test('translateCues keeps the timing of the merged cues', async () => {
  const { fetchImpl } = fakeGemini((lines) => reply(lines.map((t) => (t === 'Hello there.' ? 'Hei der.' : t))));
  const cues = await translateCues([{ start: 500, end: 1500, lines: ['Hello', 'there.'] }], fetchImpl);
  assert.deepEqual(cues, [{ start: 500, end: 1500, lines: ['Hei der.'] }]);
});

test('with a translator, YouTube translations come last', () => {
  const info = {
    subtitles: { 'en-US': [{}], de: [{}], live_chat: [{}] },
    automatic_captions: { 'en-orig': [{}], no: [{}], 'no-en-US': [{}], 'no-de': [{}] },
  };
  assert.deepEqual(subtitlePlan(info, { translate: true }).map((c) => `${c.key}${c.translate ? '*' : ''}`), ['en-US*', 'de*', 'en-orig*', 'no-en-US', 'no-de', 'no']);
  assert.deepEqual(subtitlePlan(info, { translate: false }).map((c) => c.key), ['no-en-US', 'no-de', 'no']);
  assert.deepEqual(subtitlePlan({ ...info, subtitles: { ...info.subtitles, nb: [{}] } }, { translate: true })[0], { key: 'nb', kind: 'manual' });
  assert.deepEqual(subtitlePlan(info, { translate: true, auto: false }), []);
});

test('while someone waits, a slow model does not hold up the next one', async () => {
  resetGeminiForTests();
  const before = env.geminiHedgeMs;
  env.geminiHedgeMs = 30;
  let dropped = false;
  const asked = [];
  const fetchImpl = (url, opts) => {
    const model = /models\/([^:]+):/.exec(String(url))[1];
    asked.push(model);
    if (model !== 'gemini-test') return Promise.resolve(reply(['x']));
    return new Promise((_, reject) => opts.signal.addEventListener('abort', () => {
      dropped = true;
      reject(opts.signal.reason);
    }));
  };
  const run = { models: new Set() };
  const started = Date.now();
  assert.deepEqual(await translateTexts(['a'], fetchImpl, '', run), ['x']);
  assert.ok(Date.now() - started < 1000);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(dropped, true);
  assert.deepEqual([...run.models], ['gemini-3.6-flash']);
  // It was only slower this time, so it is asked first again.
  await translateTexts(['a'], fetchImpl);
  assert.equal(asked[2], 'gemini-test');
  env.geminiHedgeMs = before;
  resetGeminiForTests();
});

test('the lighter model goes first while someone waits, the main one ahead of time', async () => {
  resetGeminiForTests();
  const before = env.geminiFastModel;
  env.geminiFastModel = 'gemini-light';
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(/models\/([^:]+):/.exec(String(url))[1]);
    return reply(['x']);
  };
  await translateTexts(['a'], fetchImpl);
  await translateTexts(['a'], fetchImpl, '', { patient: true });
  assert.deepEqual(asked, ['gemini-light', 'gemini-test']);
  env.geminiFastModel = before;
});

test('two light models are asked at once, so one that is overloaded costs no time', async () => {
  resetGeminiForTests();
  const before = [env.geminiFastModel, env.geminiHedgeMs];
  [env.geminiFastModel, env.geminiHedgeMs] = ['light-a,light-b', 5000];
  const asked = [];
  const fetchImpl = (url, opts) => {
    const model = /models\/([^:]+):/.exec(String(url))[1];
    asked.push(model);
    if (model === 'light-b') return Promise.resolve(reply(['x']));
    return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)));
  };
  const run = { models: new Set() };
  assert.deepEqual(await translateTexts(['a'], fetchImpl, '', run), ['x']);
  assert.deepEqual(asked, ['light-a', 'light-b']);
  assert.deepEqual([...run.models], ['light-b']);
  [env.geminiFastModel, env.geminiHedgeMs] = before;
});

test('gemini-flash-latest is not asked for minimal thinking, which it refuses', async () => {
  resetGeminiForTests();
  const before = env.geminiModel;
  env.geminiModel = 'gemini-flash-latest';
  const { fetchImpl, calls } = fakeGemini((lines) => reply(lines));
  await translateTexts(['a'], fetchImpl);
  assert.deepEqual(calls.map((c) => c.body.generationConfig.thinkingConfig), [{ thinkingLevel: 'low' }]);
  env.geminiModel = before;
});
