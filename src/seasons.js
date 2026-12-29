// Which season a series' trailer is for, and recaps of earlier ones.

export const RECAP = /\b(recap|story so far)\b/i;

const SEASON = /\b(?:seasons?|sesong)\s*(\d{1,2})(?:\s*(?:[-–—&]|to|and)\s*(\d{1,2}))?(?!\d)/i;

/**
 * "Welcome Back: Season 2" → { season: 2, seasons: '2', rest: 'Welcome Back' }; "Seasons 1–4 Recap" → { season: 4,
 * seasons: '1–4', rest: 'Recap' }. season is null when none is named. `known` is what the source itself says.
 */
export function seasonIn(title, known = null) {
  const text = String(title || '');
  const m = SEASON.exec(text);
  const season = m ? Number(m[2] || m[1]) : known;
  const rest = m ? `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`.replace(/\s+/g, ' ').replace(/^[\s:|,–—-]+|[\s:|,–—-]+$/g, '').replace(/\s+([:,])/g, '$1') : text.trim();
  return { season, seasons: m?.[2] ? `${m[1]}–${m[2]}` : season === null ? null : String(season), rest };
}

/** The full trailers of each season; teasers and the like only for a season that has nothing else. Recaps are kept. */
export function fullPerSeason(list, isFull) {
  const group = (t) => (t.recap ? 'recap' : (t.season ?? null));
  const complete = new Set(list.filter((t) => isFull(t)).map(group));
  return list.filter((t) => t.recap || isFull(t) || !complete.has(group(t)));
}

/** The newest season first, then what belongs to no season, then recaps; otherwise the order stays. */
export const bySeason = (a, b) => Number(Boolean(a.recap)) - Number(Boolean(b.recap)) || (b.season ?? -1) - (a.season ?? -1);

/**
 * Puts what is listed first in the list, at most `max`: the ones in `first`, then one trailer of every season and a
 * recap, then the others. A new season alone can have ten.
 */
export function onePerSeason(list, max, first = []) {
  const picked = new Set(first.filter(Boolean));
  const seen = new Set([...picked].map((t) => (t.recap ? 'recap' : t.season ?? null)));
  for (const t of list) {
    const group = t.recap ? 'recap' : t.season ?? null;
    if (!seen.has(group)) picked.add(t);
    seen.add(group);
  }
  for (const t of list) picked.add(t);
  const listed = new Set([...picked].slice(0, max));
  return [...list.filter((t) => listed.has(t)), ...list.filter((t) => !listed.has(t))];
}
