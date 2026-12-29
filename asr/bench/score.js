// Compares recognized words with captions a person made.
const SMALL = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = ' ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const SAME = { ok: 'okay', mr: 'mister', mrs: 'missus', dr: 'doctor', gonna: 'going to', wanna: 'want to', gotta: 'got to', cause: 'because', "'cause": 'because', "'em": 'them', alright: 'all right', yeah: 'yes', '&': 'and' };

/** Text → the words that count: no case, punctuation, sound descriptions, speaker names or spelling variants. */
export function normalize(text) {
  return text
    .replace(/[’‘]/g, "'")
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ')
    .replace(/^\s*(?:>>|-)?\s*[A-Z][A-Z0-9 .'#]{1,25}:\s/, ' ')
    .toLowerCase()
    .split(/[\s\-–—/…]+|\.{2,}/)
    .map((w) => w.replace(/^[^a-z0-9'&]+|[^a-z0-9'&]+$/g, '').replace(/,(?=\d{3})/g, ''))
    .flatMap((w) => {
      const bare = w.replace(/^'+|'+$/g, '');
      const same = SAME[w] ?? SAME[bare];
      if (same) return same.split(' ');
      if (/^\d{1,2}$/.test(bare)) {
        const n = Number(bare);
        return n < 20 ? [SMALL[n]] : [TENS[Math.floor(n / 10)], ...(n % 10 ? [SMALL[n % 10]] : [])];
      }
      return bare ? [bare.replace(/[^a-z0-9']/g, '')] : [];
    })
    .filter(Boolean);
}

/** Reference captions → { words: [{ w, cue, first }], spans }. Sung lines and sound descriptions are not asked for. */
export function reference(cues) {
  const words = [];
  const spans = cues.map((c) => [c.start, c.end]);
  cues.forEach((c, cue) => {
    const spoken = c.lines.filter((l) => !/[♪♫#]/.test(l)).map(normalize).flat();
    spoken.forEach((w, i) => words.push({ w, cue, first: i === 0, start: c.start }));
  });
  return { words, spans };
}

/** Edit distance over words, with the pairs that match. */
export function align(ref, hyp) {
  const n = ref.length;
  const m = hyp.length;
  const d = Array.from({ length: n + 1 }, (_, i) => Uint32Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) d[i][j] = Math.min(d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1), d[i - 1][j] + 1, d[i][j - 1] + 1);
  }
  const out = { substituted: 0, missed: 0, added: 0, pairs: [] };
  for (let i = n, j = m; i || j; ) {
    if (i && j && d[i][j] === d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      if (ref[--i] === hyp[--j]) out.pairs.push([i, j]);
      else out.substituted++;
    } else if (i && d[i][j] === d[i - 1][j] + 1) {
      out.missed++;
      i--;
    } else {
      out.added++;
      j--;
    }
  }
  return out;
}

const FAR_MS = 1500;

/** One trailer: wrong words, how far off each caption's first word is, and words where no caption is near. */
export function score(refCues, hypWords) {
  const ref = reference(refCues);
  const hyp = hypWords.flatMap((h) => normalize(h.text).map((w, i) => ({ w, start: h.start, end: h.end, first: i === 0 })));
  const a = align(ref.words.map((r) => r.w), hyp.map((h) => h.w));
  const offsets = a.pairs.filter(([i, j]) => ref.words[i].first && hyp[j].first).map(([i, j]) => hyp[j].start - ref.words[i].start);
  const invented = hyp.filter((h) => !ref.spans.some(([s, e]) => h.end > s - FAR_MS && h.start < e + FAR_MS)).length;
  return { words: ref.words.length, substituted: a.substituted, missed: a.missed, added: a.added, invented, offsets };
}

export const quantile = (list, q) => {
  if (!list.length) return NaN;
  const s = [...list].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

/** Many trailers together; each word counts the same. */
export function total(rows) {
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const offsets = rows.flatMap((r) => r.offsets);
  const abs = offsets.map(Math.abs);
  return {
    words: sum('words'),
    wer: (100 * (sum('substituted') + sum('missed') + sum('added'))) / sum('words'),
    substituted: sum('substituted'),
    missed: sum('missed'),
    added: sum('added'),
    invented: sum('invented'),
    timingMedian: quantile(abs, 0.5) / 1000,
    timingBias: quantile(offsets, 0.5) / 1000,
    timing90: quantile(abs, 0.9) / 1000,
    seconds: sum('seconds') / rows.length,
    secondsMax: Math.max(...rows.map((r) => r.seconds)),
    memoryMb: Math.max(...rows.map((r) => r.memoryMb)),
  };
}

// "About as accurate", decided before any numbers were in.
export const RULE = { wer: 3, timing: 0.15, invented: 1 };

/** TinyASR unless Whisper is clearly better at something that shows on the screen. */
export function choose(tiny, whisper) {
  const why = [];
  if (tiny.wer > whisper.wer + RULE.wer) why.push(`${(tiny.wer - whisper.wer).toFixed(1)} more wrong words per 100`);
  if (tiny.timingMedian > whisper.timingMedian + RULE.timing) why.push(`timing ${(tiny.timingMedian - whisper.timingMedian).toFixed(2)} s further off`);
  const per100 = (t) => (100 * t.invented) / t.words;
  if (per100(tiny) > per100(whisper) + RULE.invented) why.push('more words where nobody speaks');
  return { engine: why.length ? 'whisper' : 'tinyasr', why };
}
